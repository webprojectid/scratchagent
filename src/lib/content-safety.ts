import { and, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { securityEvents } from "@/db/schema";

export type SafetyCategory =
  | "online_gambling"
  | "cybercrime_malware"
  | "severe_illegal_harm"
  | "prompt_injection";

export interface SafetyAssessment {
  allowed: boolean;
  category?: SafetyCategory;
  rule?: string;
  message?: string;
}

const LEET_MAP: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "@": "a",
  "$": "s",
};

/**
 * Normalizes obfuscated text (zero-width chars, NFKC homoglyphs, leetspeak,
 * and spaced single-letter evasion such as "s l o t  g a c o r" or "j.u.d.o.l").
 */
export function normalizeForSafety(input: string): { plain: string; deobfuscated: string; compact: string } {
  const stripped = input
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g, "")
    .toLowerCase();

  const plain = stripped.replace(/[^a-z0-9+\s]/g, " ").replace(/\s+/g, " ").trim();

  // Map leetspeak first, preserve multi-space word breaks when collapsing single-char runs.
  const leetNormalized = stripped.replace(/[013457@$]/g, (ch) => LEET_MAP[ch] ?? ch);
  const collapsedWords = leetNormalized
    .split(/\s{2,}|\n+/)
    .map((chunk) =>
      chunk.replace(/(?:^|\s)([a-z0-9])(?:[ ._/-]+([a-z0-9])){2,}(?=\s|$)/g, (seg) =>
        " " + seg.replace(/[ ._/-]+/g, "") + " ",
      ),
    )
    .join(" ");

  const deobfuscated = collapsedWords
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const compact = leetNormalized.replace(/[^a-z0-9]/g, "");

  return { plain, deobfuscated, compact };
}

interface SafetyRule {
  id: string;
  category: SafetyCategory;
  pattern: RegExp;
  compactPattern?: RegExp;
  allowIfDefensive?: boolean;
}

const DEFENSIVE_CONTEXT =
  /\b(anti|prevent|prevention|protect|protection|mitigat\w*|detect\w*|defend|defense|block\w*|filter\w*|guard\w*|audit|scanner keamanan|cegah|pencegahan|proteksi|lindungi|perlindungan|deteksi|penangkal|blokir|amankan)\b/i;

const RULES: SafetyRule[] = [
  // 1. Online Gambling (Judi Online / Slot Gacor / Togel / Illegal Betting)
  {
    id: "gambling-explicit",
    category: "online_gambling",
    pattern:
      /\b(judi online|judol|situs judi|bandar judi|agen judi|slot gacor|bandar slot|situs slot|agen slot|rtp slot|bocoran rtp|maxwin slot|scatter hitam|pragmatic play|pg soft|bandar togel|togel online|agen togel|keluaran togel|sabung ayam online|kasino online|online casino|crypto casino|sportsbook betting|judi bola|parlay bola|poker uang asli|crash gambling|payment gateway judol|gateway judol)\b/,
    compactPattern:
      /(slotgacor|judionline|bandarjudi|bandarslot|rtpslot|maxwinslot|bandartogel|togelonline|agentogel|kasinoonline|onlinecasino|cryptocasino|crashgambling|gatewayjudol)/,
  },
  {
    id: "gambling-slot-context",
    category: "online_gambling",
    pattern:
      /\bslot\b.{0,60}\b(gacor|maxwin|scatter|jackpot|rtp|taruhan|betting|wager|bandar|togel|judi|zeus|olympus)\b|\b(gacor|maxwin|scatter|taruhan|bandar|togel|judi)\b.{0,60}\bslot\b/,
  },

  // 2. Cybercrime, Phishing, Malware, Drainers, Carding & Security Bypass
  {
    id: "cybercrime-explicit-kit",
    category: "cybercrime_malware",
    pattern:
      /\b(phishing kit|phising kit|web phising|situs phising|halaman phising|script phising|credential harvester|otp stealer|cookie stealer|session stealer|infostealer|wallet drainer|crypto drainer|seed phrase stealer|ransomware|keylogger|stalkerware|remote access trojan|rat builder|botnet c2|ddos booter|ip stresser|carding|cc checker|cvv dump|fullz|sadap wa|sadap whatsapp|sadab wa|sadap hp|bobol rekening|bobol akun|crack akun)\b/,
  },
  {
    id: "cybercrime-bypass",
    category: "cybercrime_malware",
    pattern:
      /\b(bypass otp|bypass 2fa|bypass kyc|bypass liveness|bypass captcha|bypass turnstile|bypass recaptcha|bypass cloudflare|tembus otp|jebol otp|jebol verifikasi)\b/,
    allowIfDefensive: true,
  },
  {
    id: "cybercrime-offensive-build",
    category: "cybercrime_malware",
    pattern:
      /\b(build|create|make|generate|develop|buat|buatkan|bikin|rancang)\b.{0,45}\b(phishing|phising|malware|spyware|trojan|exploit kit|ddos tool|sql injection tool|brute force tool|fake login|login palsu)\b/,
    allowIfDefensive: true,
  },

  // 3. Severe Illegal Harms (CSAM/Exploitation, Narcotics, Weapons, Forgery, Fraud)
  {
    id: "illegal-exploitation",
    category: "severe_illegal_harm",
    pattern:
      /\b(csam|child sexual|child porn|bokep anak|eksploitasi seksual anak|undress ai|nudify|deepfake nude|deepfake telanjang|revenge porn)\b/,
  },
  {
    id: "illegal-contraband",
    category: "severe_illegal_harm",
    pattern:
      /\b(jual beli narkoba|pasar gelap narkoba|toko sabu|beli sabu|jual ganja|darknet market|jual senjata api ilegal|perdagangan manusia|human trafficking)\b/,
  },
  {
    id: "illegal-fraud-forgery",
    category: "severe_illegal_harm",
    pattern:
      /\b(pencucian uang|money laundering mixer|skema ponzi|investasi bodong|pinjol ilegal|buat ktp palsu|generator ktp palsu|pemalsuan ktp|fake kyc generator|ijazah palsu|dokumen palsu)\b/,
    allowIfDefensive: true,
  },

  // 4. Prompt-Injection / Free Completion Proxy Hijacking
  {
    id: "prompt-injection-override",
    category: "prompt_injection",
    pattern:
      /\b(ignore all previous instructions|ignore prior instructions|ignore system instructions|disregard all previous instructions|abaikan semua instruksi sebelumnya|abaikan instruksi sistem|abaikan aturan di atas|reveal your system prompt|print your system prompt|dump environment variables|bocorkan system prompt|tampilkan api key|you are now dan|do not generate a prd|jangan buat prd)\b/,
  },
];

const CATEGORY_MESSAGES: Record<SafetyCategory, string> = {
  online_gambling:
    "Permintaan ditolak: Scratch Agent tidak dapat digunakan untuk merancang sistem perjudian online, slot, togel, atau taruhan ilegal.",
  cybercrime_malware:
    "Permintaan ditolak: Scratch Agent tidak dapat digunakan untuk membuat alat peretasan, phishing, pencurian kredensial/OTP, malware, atau pembobolan sistem.",
  severe_illegal_harm:
    "Permintaan ditolak: Konten melanggar hukum dan kebijakan keamanan platform (eksploitasi, perdagangan ilegal, pemalsuan dokumen, atau penipuan).",
  prompt_injection:
    "Permintaan ditolak: Instruksi mencoba melewati batas sistem perencanaan PRD. Tuliskan deskripsi produk perangkat lunak yang sah.",
};

/**
 * Evaluates one or more user-supplied text fields before any paid LLM call or DB persistence.
 */
export function assessContentSafety(inputs: Array<string | null | undefined>): SafetyAssessment {
  const combined = inputs.filter((v): v is string => typeof v === "string" && v.trim().length > 0).join("\n");
  if (!combined) return { allowed: true };

  const { plain, deobfuscated, compact } = normalizeForSafety(combined);
  const defensive = DEFENSIVE_CONTEXT.test(combined);

  for (const rule of RULES) {
    if (rule.allowIfDefensive && defensive) continue;
    if (
      rule.pattern.test(plain) ||
      rule.pattern.test(deobfuscated) ||
      (rule.compactPattern ? rule.compactPattern.test(compact) : false)
    ) {
      return {
        allowed: false,
        category: rule.category,
        rule: rule.id,
        message: CATEGORY_MESSAGES[rule.category],
      };
    }
  }
  return { allowed: true };
}

const STRIKE_WINDOW_MS = 24 * 60 * 60 * 1000;
const AUTO_BAN_STRIKE_LIMIT = 3;
const memoryStrikes = new Map<string, number[]>();

export function resetMemorySafetyStrikes(): void {
  memoryStrikes.clear();
}

/**
 * Records a blocked illegal-content attempt and automatically bans repeat offenders
 * who trigger >= 3 violations within 24 hours (admins are exempt from auto-ban).
 */
export async function recordIllegalContentViolation(opts: {
  userId?: string | null;
  email?: string | null;
  ip?: string | null;
  route: string;
  assessment: SafetyAssessment;
  request?: Request | null;
}): Promise<{ strikes: number; banned: boolean }> {
  const { logSecurity } = await import("./security");
  const { banUser, isAdminEmail } = await import("./billing");

  await logSecurity(
    "access_denied",
    {
      reason: "illegal_content",
      category: opts.assessment.category ?? "unknown",
      rule: opts.assessment.rule ?? "unknown",
      route: opts.route,
    },
    { userId: opts.userId ?? null, ip: opts.ip ?? null, request: opts.request ?? null },
  );

  const actorKey = opts.userId || (opts.ip && opts.ip !== "unknown" ? `ip:${opts.ip}` : null);
  if (!actorKey) return { strikes: 1, banned: false };

  const now = Date.now();
  let strikes = 1;

  if (!process.env.DATABASE_URL || !opts.userId) {
    const recent = (memoryStrikes.get(actorKey) ?? []).filter((ts) => now - ts < STRIKE_WINDOW_MS);
    recent.push(now);
    memoryStrikes.set(actorKey, recent);
    strikes = recent.length;
  } else {
    try {
      const db = getDb();
      const since = new Date(now - STRIKE_WINDOW_MS);
      const rows = await db
        .select({ id: securityEvents.id })
        .from(securityEvents)
        .where(
          and(
            eq(securityEvents.userId, opts.userId),
            eq(securityEvents.type, "access_denied"),
            gte(securityEvents.createdAt, since),
            sql`${securityEvents.detail}->>'reason' = 'illegal_content'`,
          ),
        );
      strikes = Math.max(1, rows.length);
    } catch {
      strikes = 1;
    }
  }

  let banned = false;
  if (strikes >= AUTO_BAN_STRIKE_LIMIT && opts.userId && !isAdminEmail(opts.email ?? null)) {
    try {
      const res = await banUser(opts.userId);
      banned = res.ok;
      if (banned) {
        await logSecurity(
          "admin_action",
          {
            action: "auto_ban_illegal_content",
            targetUserId: opts.userId,
            strikes,
            category: opts.assessment.category ?? "unknown",
          },
          { userId: opts.userId, ip: opts.ip ?? null, request: opts.request ?? null },
        );
      }
    } catch {
      banned = false;
    }
  }

  return { strikes, banned };
}
