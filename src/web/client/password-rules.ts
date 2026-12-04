/**
 * The server's rules for a new password (`signIn.passwordRules` in the capabilities document),
 * checked where people choose one. Passwords never reach the server (OPAQUE), so this is the only
 * place they can be checked; a modified client could skip it, which only weakens that person's
 * own password.
 */

/** The rules, from the `auth.password*` settings. */
export interface PasswordRules {
  minLength: number;
  /** How many of lowercase, uppercase, digits and symbols it must mix (1 to 4). */
  characterTypes: number;
  /** Refuse widely used passwords and ones made from the person's email or name. */
  blockCommon: boolean;
}

/** What the pages assume when the capabilities document doesn't say. */
export const DEFAULT_RULES: PasswordRules = {
  minLength: 12,
  characterTypes: 1,
  blockCommon: true,
};

/** How a password measures up: whether it may be used, a level from 0 (empty) to 4, and why. */
export interface PasswordCheck {
  ok: boolean;
  level: number;
  text: string;
}

/** Who the password is for, so it can't just be their own email or name. */
export interface PasswordOwner {
  email?: string;
  name?: string;
}

// ---------- Checking ---------- //

/** Checks a new password against the rules and says plainly what to change. */
export function checkPassword(
  password: string,
  rules: PasswordRules,
  owner: PasswordOwner = {},
): PasswordCheck {
  const length = [...password].length;
  const min = rules.minLength;

  // Length first: it matters most
  if (length === 0)
    return {
      ok: false,
      level: 0,
      text: `Use at least ${min} characters. A few unrelated words are easy to remember and hard to guess.`,
    };
  if (length < min) {
    const left = min - length;
    return {
      ok: false,
      level: length < min / 2 ? 1 : 2,
      text: `${left} more character${left === 1 ? "" : "s"} to go.`,
    };
  }

  // The mix of characters the server asks for
  const missing = missingTypes(password);
  if (4 - missing.length < rules.characterTypes) {
    return {
      ok: false,
      level: 2,
      text: `Mix in ${joinOr(missing)}: this server asks for ${rules.characterTypes} kinds of character.`,
    };
  }

  // Passwords people guess first
  if (rules.blockCommon) {
    const reason = commonReason(password, owner);
    if (reason)
      return {
        ok: false,
        level: 1,
        text: `${reason} Try a few unrelated words instead.`,
      };
  }

  // Good enough; longer is stronger
  if (length < min + 4 || new Set(password).size < 6)
    return {
      ok: true,
      level: 3,
      text: "Long enough. Longer is stronger: add another word if you like.",
    };
  return {
    ok: true,
    level: 4,
    text: "Strong. It also unlocks your notes on new devices, so keep it somewhere safe, like a password manager.",
  };
}

// ---------- Helpers ---------- //

/** The kinds of character a password lacks, in the order people read them. */
function missingTypes(password: string): string[] {
  const kinds: Array<[string, RegExp]> = [
    ["lowercase letters", /\p{Ll}/u],
    ["capital letters", /\p{Lu}/u],
    ["digits", /\p{Nd}/u],
    ["symbols", /[^\p{L}\p{Nd}]/u],
  ];
  return kinds.filter(([, test]) => !test.test(password)).map(([name]) => name);
}

/** "a", "a or b", "a, b or c". */
function joinOr(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

/** Why a password is too easy to guess, or `null` when it isn't. */
function commonReason(password: string, owner: PasswordOwner): string | null {
  const lower = password.toLowerCase();

  // One character, or a run along the alphabet, the digits or the keyboard
  if (new Set(lower).size <= 2) return "That's mostly one character.";
  if (isRun(lower)) return "That's a sequence people try first.";

  // The person's own email or name
  const local = owner.email?.split("@")[0]?.toLowerCase() ?? "";
  const names = [
    local,
    ...(owner.name?.toLowerCase().split(/\s+/) ?? []),
  ].filter((part) => part.length >= 4);
  if (names.some((part) => lower.includes(part)))
    return "It contains your email or name.";

  // Widely used passwords, with the digits and symbols people tack on stripped
  const core = lower.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (COMMON.has(lower) || COMMON.has(core))
    return "That's one of the most used passwords.";
  return null;
}

/** Rows a sequence can run along. */
const RUNS = [
  "abcdefghijklmnopqrstuvwxyz",
  "01234567890",
  "qwertyuiop",
  "asdfghjkl",
  "zxcvbnm",
  "1qaz2wsx3edc4rfv5tgb",
];

/** Whether the password is one stretch of a row, forwards or backwards, repeated or not. */
function isRun(lower: string): boolean {
  const compact = lower.replace(/[^\p{L}\p{Nd}]/gu, "");
  if (compact.length < 4) return false;
  for (const row of RUNS)
    for (const line of [row, [...row].reverse().join("")])
      for (let size = 4; size <= compact.length; size++)
        for (let start = 0; start + size <= line.length; start++) {
          const piece = line.slice(start, start + size);
          if (
            piece.repeat(Math.ceil(compact.length / size)).startsWith(compact)
          )
            return true;
        }
  return false;
}

/** Some of the most used passwords and their stems (lower case, letters only where it matters). */
const COMMON = new Set([
  "password",
  "passw0rd",
  "password1",
  "passwordpassword",
  "letmein",
  "welcome",
  "welcometo",
  "iloveyou",
  "admin",
  "administrator",
  "changeme",
  "secret",
  "trustno",
  "dragon",
  "monkey",
  "football",
  "baseball",
  "basketball",
  "soccer",
  "hockey",
  "master",
  "superman",
  "batman",
  "princess",
  "sunshine",
  "shadow",
  "michael",
  "jennifer",
  "jordan",
  "hunter",
  "harley",
  "ranger",
  "buster",
  "thomas",
  "robert",
  "daniel",
  "starwars",
  "pokemon",
  "computer",
  "internet",
  "whatever",
  "freedom",
  "qwerty",
  "qwertyuiop",
  "asdfgh",
  "zxcvbn",
  "abc",
  "abcdef",
  "login",
  "access",
  "flower",
  "summer",
  "winter",
  "spring",
  "autumn",
  "january",
  "december",
  "cookie",
  "chocolate",
  "cheese",
  "pepper",
  "ginger",
  "charlie",
  "maggie",
  "bailey",
  "tigger",
  "matrix",
  "ninja",
  "mustang",
  "corvette",
  "ferrari",
  "liverpool",
  "chelsea",
  "arsenal",
  "loveme",
  "lovely",
  "trustme",
  "helloworld",
  "hello",
  "goodbye",
  "test",
  "testing",
  "guest",
  "default",
  "letmeinplease",
  "correcthorsebatterystaple",
  "correct horse battery staple",
  "opensesame",
  "cilica",
  "notes",
  "mynotes",
]);
