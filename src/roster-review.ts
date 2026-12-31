// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Compares the people whose commits were merged during a month with the team roster.
 *
 * Commits are evidence for a reviewer, not a decision: every proposed interval starts as not
 * eligible for adoption, and nothing here ends or edits an interval that is already recorded.
 */
import type { Commit, MergedCommits } from "./commits.ts";
import { findRosterMember, isBot, normaliseIdentity, parseRoster, rosterLogin } from "./identity.ts";
import { appendJson } from "./json-edit.ts";
import type { Identity, MembershipInterval, RosterMember } from "./types.ts";

export const ROSTER_PATH = ".aidlc-usage/team.json";
const EMPTY_ROSTER = '{\n  "members": []\n}\n';

export interface ReviewMonth {
  /** `YYYY-MM`. */
  month: string;
  /** Start of the month, inclusive. */
  from: Date;
  /** Start of the next month, exclusive. */
  to: Date;
}

interface Evidence {
  /** Days of the first and latest commit, `YYYY-MM-DD`. */
  first: string;
  latest: string;
  commits: number;
}

interface Proposal {
  name: string;
  /** Who this is about, for finding their roster entry. The first one is the most stable. */
  identities: Identity[];
  /** Identify the proposal across runs. The pull request remembers them. */
  keys: string[];
}

/** Someone who committed but isn't on the roster. */
export interface NewContributor extends Proposal, Evidence {
  github: string | null;
  emails: string[];
}

/** A roster member who committed after their last membership ended, or who never had one. */
export interface ReturningMember extends Proposal, Evidence {
  /** Exclusive end of the last membership, or null when none is recorded. */
  ended: string | null;
  role?: string;
}

/** An address that belongs to a roster member but isn't on the roster, so the usage report can't match it. */
export interface NewEmail extends Proposal {
  author: Identity;
}

export interface QuietMember {
  name: string;
  /** Day of the last commit merged before the month, or null when there is none. */
  last_commit: string | null;
}

export interface RosterReview {
  month: ReviewMonth;
  /** Commits considered, without merge commits and bots. */
  commits: number;
  contributors: NewContributor[];
  returning: ReturningMember[];
  emails: NewEmail[];
  quiet: QuietMember[];
}

export interface Account {
  login: string;
  bot: boolean;
}

/** Finds the GitHub account behind a commit, or null when its email isn't linked to one. */
export type AccountLookup = (sha: string) => Promise<Account | null>;

/** The given calendar month in UTC, or the last completed one. */
export function reviewMonth(value: string | undefined, now: Date): ReviewMonth {
  if (value && !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new Error(`Invalid --month value: ${value} (use a month such as 2026-01)`);
  }
  const from = value
    ? new Date(`${value}-01T00:00:00.000Z`)
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1));
  const to = new Date(from);
  to.setUTCMonth(to.getUTCMonth() + 1);
  if (to > now) throw new Error(`--month ${value} is not over yet. Review a completed month.`);
  return { month: from.toISOString().slice(0, 7), from, to };
}

/**
 * `lookup` is asked only about authors the roster doesn't recognise. Without it, GitHub logins
 * come from the roster and noreply addresses alone, as in the usage report.
 */
export async function reviewRoster(
  roster: RosterMember[] | null,
  history: MergedCommits,
  month: ReviewMonth,
  lookup: AccountLookup | null,
): Promise<RosterReview> {
  const byMember = new Map<RosterMember, Commit[]>();
  const strangers = new Map<string, { login: string | null; commits: Commit[] }>();
  const emails: NewEmail[] = [];
  let considered = 0;

  for (const commits of groupByAuthor(history.merged)) {
    const { author, sha } = commits[0];
    const listed = findRosterMember(roster, author);
    let login = author.login;
    if (!listed && lookup) {
      const account = await lookup(sha);
      if (account && (account.bot || isBot("", account.login))) continue;
      if (account) login = account.login;
    }
    const member =
      listed ?? (login ? findMember(roster, loginIdentity(login)) : undefined) ?? findMember(roster, author);
    if (member && !listed) emails.push({ ...describe(member), author, keys: [`email:${author.email}`] });
    considered += commits.length;
    if (member) {
      byMember.set(member, [...(byMember.get(member) ?? []), ...commits]);
    } else {
      const key = login ? loginIdentity(login).key : author.key;
      const known = strangers.get(key);
      strangers.set(key, { login: known?.login ?? login, commits: [...(known?.commits ?? []), ...commits] });
    }
  }

  return {
    month,
    commits: considered,
    contributors: [...strangers.values()].map(toContributor).sort(byName),
    returning: [...byMember].flatMap(([member, commits]) => toReturning(member, commits)).sort(byName),
    emails: emails.sort(byName),
    quiet: findQuiet(roster ?? [], byMember, history, month).sort(byName),
  };
}

function toContributor({ login, commits }: { login: string | null; commits: Commit[] }): NewContributor {
  const authors = [...new Map(commits.map((c) => [c.author.key, c.author])).values()];
  const identities = login ? [loginIdentity(login), ...authors] : authors;
  const found = evidence(commits);
  return {
    // Newest day first, so the name is the one used most recently.
    name: commits.toSorted((a, b) => b.day.localeCompare(a.day))[0].author.name || login || authors[0].email,
    github: login,
    // The login already covers its own noreply addresses. One with a former login still needs listing.
    emails: [
      ...new Set(authors.filter((a) => a.login === null || a.login !== login?.toLowerCase()).map((a) => a.email)),
    ],
    identities,
    keys: [...new Set(identities.map((i) => i.key)), intervalKey(identities, found.first)],
    ...found,
  };
}

function toReturning(member: RosterMember, commits: Commit[]): ReturningMember[] {
  const { memberships } = member;
  if (memberships === undefined) return [];
  // Work done during a membership but merged after it ended doesn't make someone a returning member.
  const after = commits.filter((c) => allEndedBy(memberships, c.day));
  if (after.length === 0) return [];
  const last = memberships.at(-1);
  const about = describe(member);
  const found = evidence(after);
  return [
    {
      ...about,
      keys: [intervalKey(about.identities, found.first)],
      ended: last?.until ?? null,
      ...(last?.role === undefined ? {} : { role: last.role }),
      ...found,
    },
  ];
}

/** Members on the last day of the month with no commits in it. */
function findQuiet(
  roster: RosterMember[],
  active: ReadonlyMap<RosterMember, unknown>,
  history: MergedCommits,
  month: ReviewMonth,
): QuietMember[] {
  const lastDay = new Date(month.to.getTime() - 1).toISOString().slice(0, 10);
  const quiet = roster.filter(
    (m) =>
      !active.has(m) &&
      (m.memberships === undefined || m.memberships.some((i) => i.from <= lastDay && !hasEnded(i, lastDay))),
  );
  if (quiet.length === 0) return [];
  const lastCommit = new Map<RosterMember, string>();
  for (const commits of groupByAuthor(history.earlier())) {
    const member = findMember(roster, commits[0].author);
    if (member) lastCommit.set(member, maxDay([...commits.map((c) => c.day), lastCommit.get(member) ?? ""]));
  }
  return quiet.map((m) => ({ name: m.name, last_commit: lastCommit.get(m) ?? null }));
}

export interface ProposedRoster {
  text: string;
  changed: boolean;
  /** Keys to remember: every proposal the roster now has, or that a reviewer decided on. */
  keys: string[];
  /** People whose proposal a reviewer removed, so it wasn't added again. */
  removed: string[];
  /** People whose proposal doesn't fit this roster, so a reviewer has to look at it. */
  unplaced: string[];
}

/**
 * Adds the proposals to a roster document, leaving the rest of its text as it is. The document
 * can be a review branch that reviewers have edited and that is older than the approved roster.
 * `decided` holds the keys of earlier proposals: those now missing were removed by a reviewer.
 */
export function proposeRoster(
  text: string | null,
  review: RosterReview,
  decided: ReadonlySet<string> = new Set(),
): ProposedRoster {
  const original = text ?? EMPTY_ROSTER;
  let current = original;
  let members = parseRosterText(current);
  const removed = new Set<string>();
  const unplaced = new Set<Proposal>();

  const locate = (proposal: Proposal) =>
    proposal.identities.map((i) => findMember(members, i)).find((m) => m !== undefined);
  const append = (proposal: Proposal, path: (string | number)[], value: unknown) => {
    const next = appendJson(current, ["members", ...path], value);
    try {
      members = parseRosterText(next);
      current = next;
    } catch {
      // It clashes with another entry. That must not hold up everyone else's proposals.
      unplaced.add(proposal);
    }
  };
  const addEmail = (proposal: Proposal, member: RosterMember, email: string) =>
    append(proposal, [members.indexOf(member), "emails"], email);
  const addInterval = (person: NewContributor | ReturningMember, ended: string | null, role?: string) => {
    const member = locate(person);
    const intervals = member?.memberships;
    const hasLater = intervals?.some((m) => m.from >= (ended ?? "")) ?? false;
    if (intervals && !allEndedBy(intervals, person.first)) {
      // Covered by an earlier proposal, or this roster doesn't know yet that the membership ended.
      if (!hasLater) unplaced.add(person);
    } else if (decided.has(intervalKey(person.identities, person.first))) {
      if (!hasLater) removed.add(person.name);
    } else if (!hasLater && [...decided].some((key) => key.startsWith(intervalKey(person.identities, "")))) {
      removed.add(person.name);
    } else if (!member || !intervals) {
      unplaced.add(person);
    } else {
      append(person, [members.indexOf(member), "memberships"], {
        ...(role === undefined ? {} : { role }),
        eligible_for_adoption: false,
        from: person.first,
      });
    }
  };

  for (const person of review.contributors) {
    if (locate(person)) {
      // Proposed in an earlier run. Add what is new since then, including a login GitHub has linked
      // in the meantime, which its noreply address stands for.
      for (const identity of person.identities) {
        const member = locate(person);
        if (!member || findRosterMember(members, identity)) continue;
        if (decided.has(identity.key) && !findMember(members, identity)) removed.add(person.name);
        else addEmail(person, member, identity.email);
      }
      if (locate(person)?.memberships) addInterval(person, null);
    } else if (person.keys.some((key) => decided.has(key))) {
      removed.add(person.name);
    } else {
      append(person, [], {
        name: person.name,
        ...(person.github ? { github: person.github } : {}),
        ...(person.emails.length > 0 ? { emails: person.emails } : {}),
        memberships: [{ eligible_for_adoption: false, from: person.first }],
      });
    }
  }
  for (const address of review.emails) {
    const member = locate(address);
    const owner = findRosterMember(members, address.author);
    const isDecided = address.keys.some((key) => decided.has(key));
    // Before this member was on the roster, the address may have been part of proposing them.
    const wasTheirs = [address.author, address.identities[0]].every((i) => decided.has(i.key));
    if (owner) {
      if (owner !== member && !isDecided) unplaced.add(address);
    } else if (isDecided || wasTheirs) {
      removed.add(address.name);
    } else if (member) {
      addEmail(address, member, address.author.email);
    } else {
      unplaced.add(address);
    }
  }
  for (const person of review.returning) addInterval(person, person.ended, person.role);

  const proposals: Proposal[] = [...review.contributors, ...review.returning, ...review.emails];
  return {
    text: current,
    changed: current !== original,
    keys: proposals.filter((p) => !unplaced.has(p)).flatMap((p) => p.keys),
    removed: [...removed],
    unplaced: [...new Set([...unplaced].map((p) => p.name))],
  };
}

export function hasProposals(review: RosterReview): boolean {
  return review.contributors.length + review.returning.length + review.emails.length > 0;
}

export function parseRosterText(text: string): RosterMember[] {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new Error(`Roster ${ROSTER_PATH} is not valid JSON: ${(error as Error).message}`);
  }
  return parseRoster(document, ROSTER_PATH);
}

/** Also finds a login that a member lists only as a noreply address, which roster validation counts as theirs. */
function findMember(roster: RosterMember[] | null, id: Identity): RosterMember | undefined {
  return (
    findRosterMember(roster, id) ??
    roster?.find((m) => id.login !== null && m.emails.some((e) => normaliseIdentity(e, "").login === id.login))
  );
}

/** Identifies a proposed interval by person and start. Without a start, the prefix of all of theirs. */
function intervalKey(identities: Identity[], first: string): string {
  return `interval:${identities[0]?.key} ${first}`;
}

/** The identity a login has in commits made with its GitHub noreply address. */
function loginIdentity(login: string): Identity {
  return normaliseIdentity(`${login}@users.noreply.github.com`, "");
}

function describe(member: RosterMember): Pick<Proposal, "name" | "identities"> {
  const login = rosterLogin(member);
  const emails = member.emails.toSorted().map((e) => normaliseIdentity(e, ""));
  return { name: member.name, identities: login ? [loginIdentity(login), ...emails] : emails };
}

function groupByAuthor(commits: Commit[]): Commit[][] {
  const groups = new Map<string, Commit[]>();
  for (const commit of commits) {
    const group = groups.get(commit.author.key);
    if (group) group.push(commit);
    else groups.set(commit.author.key, [commit]);
  }
  return [...groups.values()];
}

function evidence(commits: Commit[]): Evidence {
  const days = commits.map((c) => c.day).sort();
  return { first: days[0], latest: maxDay(days), commits: commits.length };
}

const maxDay = (days: string[]) => days.toSorted()[days.length - 1];
const hasEnded = (m: MembershipInterval, day: string) => m.until !== undefined && m.until <= day;
const allEndedBy = (memberships: MembershipInterval[], day: string) => memberships.every((m) => hasEnded(m, day));
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
