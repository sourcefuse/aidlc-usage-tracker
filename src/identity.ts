// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import { isCalendarDay } from "./dates.ts";
import type { Identity, MembershipInterval, RosterMember } from "./types.ts";

const NOREPLY_DOMAIN = "@users.noreply.github.com";
const MEMBERSHIP_FIELDS = ["role", "eligible_for_adoption", "from", "until"];
const QUOTES = new Set(['"', "'", "“", "”", "‘", "’"]);

/**
 * Trims whitespace and surrounding quote characters. Implemented as a linear scan rather
 * than a regex because git author fields are untrusted input (avoids ReDoS).
 */
function trimQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (QUOTES.has(value[start]) || value[start].trim() === "")) start++;
  while (end > start && (QUOTES.has(value[end - 1]) || value[end - 1].trim() === "")) end--;
  return value.slice(start, end);
}

/** `12345+login@users.noreply.github.com` or `login@users.noreply.github.com` -> `login`. */
function noreplyLogin(email: string): string | null {
  if (!email.endsWith(NOREPLY_DOMAIN)) return null;
  const local = email.slice(0, -NOREPLY_DOMAIN.length);
  const login = local.slice(local.indexOf("+") + 1);
  return login && !login.includes("@") ? login : null;
}

/** Normalises a git author into a stable identity. Handles noreply addresses and stray quotes. */
export function normaliseIdentity(rawEmail: string, rawName: string): Identity {
  const email = trimQuotes(rawEmail).toLowerCase();
  const name = trimQuotes(rawName);
  const login = noreplyLogin(email);
  return { key: login ? `github:${login}` : email, email, login, name };
}

export function isBot(email: string, name: string): boolean {
  return /\[bot\]/i.test(name) || /\[bot\]/i.test(email);
}

/** Validates a parsed roster document and normalises identities and membership dates. */
export function parseRoster(document: unknown, source: string): RosterMember[] {
  const members = (document as { members?: unknown } | null)?.members;
  if (!Array.isArray(members)) throw new Error(`Roster ${source} must be an object with a "members" array.`);
  const roster = members.map((m, i) => {
    const r = (m ?? {}) as Record<string, unknown>;
    if (typeof r.name !== "string" || !r.name.trim()) throw new Error(`Roster member #${i + 1} needs a "name".`);
    const emails = Array.isArray(r.emails) ? r.emails.filter((e): e is string => typeof e === "string") : [];
    return {
      name: r.name.trim(),
      github: typeof r.github === "string" && r.github.trim() ? r.github.trim().replace(/^@/, "") : null,
      emails: emails.map((e) => normaliseIdentity(e, "").email),
      memberships: r.memberships,
    };
  });
  return validateRosterMemberships(roster, source);
}

/** Also used for rosters supplied programmatically to the report builder. */
export function validateRosterMemberships(
  roster: (Omit<RosterMember, "memberships"> & { memberships?: unknown })[],
  source: string,
): RosterMember[] {
  const members = roster.map<RosterMember>(({ memberships, ...member }, i) => {
    if (memberships === undefined) return member;
    const location = `Roster ${source} member #${i + 1} (${member.name}) memberships`;
    if (!Array.isArray(memberships)) throw new Error(`${location} must be an array.`);
    const intervals = memberships.map((value, index) => ({
      interval: parseMembership(value, `${location}[${index}]`),
      index,
    }));
    intervals.sort((a, b) => a.interval.from.localeCompare(b.interval.from));
    for (let j = 1; j < intervals.length; j++) {
      const previous = intervals[j - 1];
      const next = intervals[j];
      if (previous.interval.until === undefined || next.interval.from < previous.interval.until) {
        throw new Error(`${location}[${next.index}] overlaps memberships[${previous.index}].`);
      }
    }
    return { ...member, memberships: intervals.map(({ interval }) => interval) };
  });
  if (members.every((m) => m.memberships === undefined)) return members;
  const owners = new Map<string, number>();
  for (const [i, member] of members.entries()) {
    const login = rosterLogin(member);
    const aliases = new Set(login ? [`github:${login}`] : []);
    for (const email of member.emails) {
      const id = normaliseIdentity(email, "");
      if (id.email) aliases.add(id.email);
      if (id.login) aliases.add(id.key);
    }
    for (const alias of aliases) {
      const other = owners.get(alias);
      if (other === undefined) owners.set(alias, i);
      else if (member.memberships !== undefined || members[other].memberships !== undefined) {
        throw new Error(
          `Roster ${source} members #${other + 1} and #${i + 1} share identity ${alias}. Use one roster entry per identity.`,
        );
      }
    }
  }
  return members;
}

function parseMembership(value: unknown, location: string): MembershipInterval {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${location} must be an object.`);
  }
  // A misspelt `until` would otherwise turn a closed interval into an ongoing one.
  const unknown = Object.keys(value).find((key) => !MEMBERSHIP_FIELDS.includes(key));
  if (unknown !== undefined) {
    throw new Error(`${location} has an unknown field "${unknown}" (use ${MEMBERSHIP_FIELDS.join(", ")}).`);
  }
  const { role, eligible_for_adoption, from, until } = value as Record<string, unknown>;
  if (role !== undefined && (typeof role !== "string" || !role.trim())) {
    throw new Error(`${location}.role must be a non-empty string when present.`);
  }
  if (typeof eligible_for_adoption !== "boolean") {
    throw new Error(`${location}.eligible_for_adoption must be true or false.`);
  }
  if (!isCalendarDay(from)) throw new Error(`${location}.from must be a valid UTC date (YYYY-MM-DD).`);
  if (until !== undefined && !isCalendarDay(until)) {
    throw new Error(`${location}.until must be a valid UTC date (YYYY-MM-DD).`);
  }
  if (until !== undefined && until <= from) throw new Error(`${location}.until must be after .from.`);
  return {
    ...(role === undefined ? {} : { role: role.trim() }),
    eligible_for_adoption,
    from,
    ...(until === undefined ? {} : { until }),
  };
}

/**
 * A roster member's GitHub login, lower-cased: the `github` field, otherwise the login in a
 * GitHub noreply email (the alphabetically first, if several), otherwise null.
 */
export function rosterLogin(m: RosterMember): string | null {
  if (m.github) return m.github.toLowerCase();
  const logins = m.emails.map(noreplyLogin).filter((l): l is string => l !== null);
  return logins.length > 0 ? logins.map((l) => l.toLowerCase()).sort()[0] : null;
}

export function findRosterMember(roster: RosterMember[] | null, id: Identity): RosterMember | undefined {
  const login = id.login?.toLowerCase() ?? null;
  return roster?.find((m) => (login !== null && rosterLogin(m) === login) || m.emails.includes(id.email));
}
