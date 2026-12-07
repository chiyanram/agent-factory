// people — the other people who have an account on this Linux host, read from /etc/passwd (ADR-0032 V1). The srt
// runner hides only the home of the person it runs as (srt-plan.ts), so a run can read whatever another person on the
// host left readable: their home, a shared folder, a socket. The srt probe refuses such a host, and it runs the vm
// runner instead.
//
// A person's account is one with a uid of 1000 or more, or a home under /home: a user that useradd --system made for
// a person's service, such as the factory user, counts too. System accounts, root and nobody do not, so a laptop with
// one person and the usual services has no one else. An account a directory service keeps (LDAP, sssd) is not in the
// file and is not seen; the vm runner is the answer on such a host too.

import { readFile } from "node:fs/promises";
import type { Result } from "../forge/api.js";

const PASSWD = "/etc/passwd";
const FIRST_PERSON = 1000;
const NOBODY = 65534;

type Account = { readonly name: string; readonly uid: number; readonly home: string };

const ACCOUNT = /^([^:]+):[^:]*:(\d+):[^:]*:[^:]*:([^:]*):[^:]*$/;

function accountOf(line: string): Account | undefined {
  const found = ACCOUNT.exec(line);
  return found === null ? undefined : { name: String(found[1]), uid: Number(found[2]), home: String(found[3]) };
}

function person(account: Account): boolean {
  const regular = account.uid >= FIRST_PERSON && account.uid !== NOBODY;
  return regular || account.home.startsWith("/home/");
}

export function othersIn(passwd: string, uid: number): readonly string[] {
  return passwd
    .split("\n")
    .map(accountOf)
    .filter((a): a is Account => a !== undefined && a.uid !== uid && person(a))
    .map((a) => a.name);
}

export type ReadText = (path: string) => Promise<string>;

export async function othersOnHost(
  uid: number,
  read: ReadText = (p) => readFile(p, "utf8"),
): Promise<Result<readonly string[]>> {
  try {
    return { kind: "ok", value: othersIn(await read(PASSWD), uid) };
  } catch (error: unknown) {
    const said = error instanceof Error ? error.message : String(error);
    return { kind: "failed", reason: `cannot read ${PASSWD} to see who else has an account on this host: ${said}` };
  }
}

export function sharedHost(others: readonly string[]): string {
  return others.length === 0
    ? ""
    : `other people have an account on this host (${others.join(", ")}): srt hides only your own home, so a run could read what they left readable; use the vm runner here`;
}
