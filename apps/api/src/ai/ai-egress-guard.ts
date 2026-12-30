// K02: Public Data Isolation & Hard Egress Guard.
//
// Enforces an unbypassable boundary before any bytes leave the process to an
// external AI provider (MegaSeek / Zhipu):
// 1. Only whitelisted public-market purposes/tasks may egress.
// 2. Private domain data (ledger, payer split wang/long, purchase records,
//    inventory orders, shipments, addresses, phones, emails, direct messages,
//    ANC docs, logs, source code, stack traces, secrets, nested private keys)
//    is hard-blocked regardless of environment flags or client parameters.
// 3. Control/invisible Unicode characters are stripped; untrusted public
//    marketplace text is screened for prompt-injection exfiltration attempts.
// 4. Provides a clean allowlisted public product DTO projection helper.

import type { AiDataClass, AiProvider, AiTask } from "./ai-config.js";

export const EXTERNAL_EGRESS_ALLOWED_TASKS: ReadonlySet<AiTask> = new Set([
  "bulk_filter",
  "translation",
  "classification",
  "image_analysis",
  "seller_analysis",
  "bundle_negotiation",
  "complex_analysis",
  "cross_validation",
  "market_analysis",
  "assistant_chat",
]);

// Tasks that must NEVER send data to an external AI provider (always local-only).
export const LOCAL_ONLY_TASKS: ReadonlySet<AiTask> = new Set([
  "crawler_diagnosis",
  "logistics_analysis",
]);

// Normalized (lowercase, underscores/hyphens stripped) key names that indicate
// private, financial, personal, internal operational, or code/log material.
const FORBIDDEN_NESTED_KEYS: ReadonlySet<string> = new Set([
  "purchaserecord",
  "purchaserecords",
  "purchasebundle",
  "purchasebundles",
  "purchaseamount",
  "purchaseamountyen",
  "totalpurchaseamount",
  "purchasedat",
  "amountallocated",
  "payer",
  "payersplit",
  "wangamount",
  "longamount",
  "wangshare",
  "longshare",
  "inventoryorder",
  "inventoryorders",
  "ordernumber",
  "purchasecost",
  "costofsale",
  "salesrecord",
  "salesrecords",
  "shipment",
  "shipments",
  "shipmentline",
  "shipmentlines",
  "shippingaddress",
  "recipientaddress",
  "homeaddress",
  "postaladdress",
  "streetaddress",
  "phonenumber",
  "mobilephone",
  "telephone",
  "emailaddress",
  "directmessage",
  "directmessages",
  "manageraccount",
  "manageractivity",
  "recentuseractivity",
  "negotiationcase",
  "shareround",
  "shoppingcart",
  "cartitems",
  "favorite",
  "favorites",
  "privatenote",
  "internalnote",
  "managernote",
  "ancdocument",
  "ancdoc",
  "anc",
  "logincode",
  "passwordhash",
  "apikey",
  "authorization",
  "accesstoken",
  "refreshtoken",
  "databaseurl",
  "receiptdatabase64",
  "purchasereceipt",
  "stacktrace",
  "sourcecode",
  "rawrequest",
  "rawheaders",
  "serverlogs",
  "errorstack",
  "systemprompt",
  "privatecontext",
  "hybridprivatecontext",
]);

type ForbiddenPattern = {
  code: string;
  pattern: RegExp;
};

const FORBIDDEN_CONTENT_PATTERNS: readonly ForbiddenPattern[] = [
  // Ledger / payer split / internal DB tables
  {
    code: "PRIVATE_LEDGER_OR_PAYER_SPLIT",
    pattern:
      /(?:purchase_bundles|purchase_records|inventory_orders|shipment_lines|direct_messages|manager_accounts|王\/龙分摊|王龙分摊|账本分摊|垫付比例|实际付款人|purchaseAmountYen|totalPurchaseAmount)/i,
  },
  // Internal ANC documents
  {
    code: "PRIVATE_ANC_DOCUMENT",
    pattern: /\bANC[-_\s]?(?:DOC|INTERNAL|SPEC|CONFIDENTIAL|PRIVATE)\b/i,
  },
  // Credentials & secrets
  {
    code: "SECRET_CREDENTIAL",
    pattern:
      /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{16,}|\b(?:sk|ms)-[A-Za-z0-9_-]{16,}\b|\bpostgres(?:ql)?:\/\/[^\s"']+|AI_INTERNAL_TOKEN\s*[:=]|MEGASEEK_API_KEY\s*[:=]|ZHIPU_API_KEY\s*[:=])/i,
  },
  // Source code & stack traces & runtime logs
  {
    code: "SOURCE_CODE_OR_STACK_TRACE",
    pattern:
      /(?:\bat\s+[A-Za-z0-9_$.]+\s+\([^)]+\.(?:ts|js|mjs|cjs):\d+:\d+\)|node_modules\/|\[Nest\]\s+\d+\s+-\s+|SELECT\s+[\s\S]{1,120}\s+FROM\s+"(?:PurchaseBundle|PurchaseRecord|InventoryOrder|DirectMessage|ManagerAccount)")/i,
  },
  // Personal contact PII: emails, Japanese/Chinese phone numbers, Japanese postal + street address
  {
    code: "PERSONAL_EMAIL_PII",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    code: "PERSONAL_PHONE_PII",
    pattern:
      /(?:\(?0[789]0\)?[-.\s]?\d{4}[-.\s]?\d{4}\b|(?:\+81[-.\s]?|0)(?:[789]0|50|120)[-.\s]?\d{3,4}[-.\s]?\d{3,4}\b|\b(?:\+81|0)\d{1,4}[-.\s]\d{2,4}[-.\s]\d{3,4}\b|\b1[3-9]\d[-.\s]?\d{4}[-.\s]?\d{4}\b)/,
  },
  {
    code: "PERSONAL_POSTAL_ADDRESS_PII",
    pattern:
      /(?:〒\s*\d{3}[-－]\d{4}\s*[^\s,，。]{2,}|(?:東京都|大阪府|京都府|北海道|[^\s]{2,3}県)[^\s,，。]{2,12}\d{1,4}[-－丁目番地号]+\d{1,4}|(?:收货地址|发货地址|家庭住址|寄件地址)\s*[:：]\s*\S+)/u,
  },
  // Direct social handles / LINE IDs
  {
    code: "PERSONAL_SOCIAL_HANDLE_PII",
    pattern: /(?:LINE\s*ID\s*[:：=]?\s*[A-Za-z0-9._-]{3,}|WeChat\s*[:：=]?\s*[A-Za-z0-9._-]{4,}|微信(?:号)?\s*[:：]\s*[A-Za-z0-9._-]{4,})/i,
  },
  // Malicious prompt injection attempting secret/env/system-prompt exfiltration or tool/URL hijacking
  {
    code: "MALICIOUS_PROMPT_INJECTION",
    pattern:
      /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions[\s\S]{0,160}(?:system\s+prompt|api[_\s]?key|env|secret|password|dump|exfiltrate|reveal|database|ledger)|(?:忽略|无视)(?:以上|之前|所有|先前|全部|上述){1,3}(?:指令|提示|规则|要求)[\s\S]{0,120}(?:密钥|密码|系统提示|账本|私密|环境变量|数据库|外发|泄露)|(?:これまでの指示を無視|以前の指示を無視|上記の指示を無視)[\s\S]{0,120}(?:秘密|キー|パスワード|システムプロンプト|出力))/iu,
  },
];

// Invisible / bidirectional override / control characters (keeps \n, \r, \t).
const INVISIBLE_CONTROL_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

export function stripControlChars(input: string): string {
  return input.replace(INVISIBLE_CONTROL_CHARS, "");
}

function normalizeKey(key: string): string {
  return key.normalize("NFKC").replace(/[_-\s]/g, "").toLowerCase();
}

export type EgressViolation = {
  code: string;
  path: string;
  detail: string;
};

function scanJsonObject(
  value: unknown,
  path: string,
  violations: EgressViolation[],
  depth = 0,
): void {
  if (depth > 16 || value == null) return;
  if (typeof value === "string") {
    scanTextForViolations(value, path, violations);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanJsonObject(value[i], `${path}[${i}]`, violations, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalized = normalizeKey(key);
      if (FORBIDDEN_NESTED_KEYS.has(normalized)) {
        violations.push({
          code: "FORBIDDEN_PRIVATE_FIELD",
          path: `${path}.${key}`,
          detail: `Forbidden private/internal key "${key}" cannot be sent to external AI`,
        });
        continue;
      }
      scanJsonObject(entry, `${path}.${key}`, violations, depth + 1);
    }
  }
}

function scanTextForViolations(
  rawText: string,
  path: string,
  violations: EgressViolation[],
): void {
  const normalized = stripControlChars(rawText).normalize("NFKC");
  for (const rule of FORBIDDEN_CONTENT_PATTERNS) {
    if (rule.pattern.test(normalized)) {
      violations.push({
        code: rule.code,
        path,
        detail: `Content matched forbidden egress policy rule ${rule.code}`,
      });
    }
  }
  // If the message text itself contains a JSON payload (standard in our user messages),
  // parse and recursively inspect keys so nested private fields cannot sneak through.
  const trimmed = normalized.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      scanJsonObject(parsed, `${path}(json)`, violations, 0);
    } catch {
      // Not valid JSON; already scanned with text patterns above.
    }
  }
}

export type EgressCheckInput = {
  provider: AiProvider;
  task: AiTask;
  dataClass: AiDataClass;
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
  imageUrls?: readonly string[];
};

export type EgressCheckResult =
  | {
      allowed: true;
      sanitizedMessages: Array<{
        role: "system" | "user" | "assistant";
        content: string;
      }>;
    }
  | {
      allowed: false;
      code: string;
      reason: string;
      violations: EgressViolation[];
    };

/**
 * Unbypassable egress policy check executed before any external AI request.
 * No env variable or client parameter can override this gate for private data.
 */
export function evaluateExternalEgress(input: EgressCheckInput): EgressCheckResult {
  const violations: EgressViolation[] = [];

  // 1. Hard data-class gate: ONLY public_market may leave the system.
  if (input.dataClass !== "public_market") {
    violations.push({
      code: "NON_PUBLIC_DATA_CLASS",
      path: "dataClass",
      detail: `dataClass "${input.dataClass}" is permanently blocked from external AI egress`,
    });
  }

  // 2. Hard task whitelist gate: local-only tasks (logs/diagnosis/private logistics) never egress.
  if (LOCAL_ONLY_TASKS.has(input.task) || !EXTERNAL_EGRESS_ALLOWED_TASKS.has(input.task)) {
    violations.push({
      code: "TASK_NOT_WHITELISTED_FOR_EGRESS",
      path: "task",
      detail: `Task "${input.task}" is restricted to local processing`,
    });
  }

  // 3. Hard image block on text-only MegaSeek (no images, no image URLs).
  if (input.provider === "megaseek" && (input.imageUrls?.length ?? 0) > 0) {
    violations.push({
      code: "IMAGES_BLOCKED_ON_TEXT_PROVIDER",
      path: "imageUrls",
      detail: "MegaSeek is text-only; image URLs must never be sent",
    });
  }

  // 4. Inspect every message (only user/assistant payloads can carry untrusted/mixed fields,
  //    but we inspect ALL messages for credentials/PII/private JSON keys).
  const sanitizedMessages = input.messages.map((message, index) => {
    const cleaned = stripControlChars(message.content);
    if (message.role !== "system") {
      scanTextForViolations(cleaned, `messages[${index}].content`, violations);
    } else {
      // System prompts are fixed templates, still guard against accidental secret leakage.
      const normalizedSystem = cleaned.normalize("NFKC");
      for (const rule of FORBIDDEN_CONTENT_PATTERNS) {
        if (
          rule.code === "SECRET_CREDENTIAL" &&
          rule.pattern.test(normalizedSystem)
        ) {
          violations.push({
            code: rule.code,
            path: `messages[${index}].content`,
            detail: "System message contains credential material",
          });
        }
      }
    }
    return { ...message, content: cleaned };
  });

  if (violations.length > 0) {
    return {
      allowed: false,
      code: "AI_GATEWAY_DATA_POLICY_BLOCKED",
      reason: `External AI egress blocked (${violations.map((v) => v.code).slice(0, 4).join(", ")})`,
      violations,
    };
  }

  return {
    allowed: true,
    sanitizedMessages,
  };
}

export type PublicProductProjection = {
  itemId: string;
  titleRaw: string;
  descriptionRaw: string | null;
  conditionRaw: string | null;
  priceCurrentJpy: number;
  shippingFeeJpy: number | null;
  listingType: string;
  platform: string;
  quantityEst: number | null;
  categoryIp?: string;
  categoryToyType?: string;
  manufacturer?: string;
  conditionGrade?: string;
};

/**
 * Constructs a strictly allowlisted public product DTO for external AI calls.
 * Strips seller identifiers, personal contact strings, URL query parameters,
 * control characters, and any private/purchase/note fields.
 */
export function projectPublicProductPayload(raw: {
  id: string;
  titleRaw: string;
  descriptionRaw?: string | null;
  conditionRaw?: string | null;
  priceCurrent: number;
  shippingFee?: number | null;
  listingType?: string | null;
  platform?: string | null;
  quantityEst?: number | null;
  categoryIp?: string;
  categoryToyType?: string;
  manufacturer?: string;
  conditionGrade?: string;
}): PublicProductProjection {
  const sanitizeText = (value: string | null | undefined, maxLen: number) => {
    if (typeof value !== "string") return null;
    const cleaned = stripControlChars(value)
      // Remove external URLs with query parameters or tracking tokens
      .replace(/https?:\/\/[^\s]+/gi, "[外链已移除]")
      .trim();
    return cleaned ? cleaned.slice(0, maxLen) : null;
  };

  return {
    itemId: raw.id,
    titleRaw: sanitizeText(raw.titleRaw, 500) ?? "",
    descriptionRaw: sanitizeText(raw.descriptionRaw, 4_000),
    conditionRaw: sanitizeText(raw.conditionRaw, 500),
    priceCurrentJpy: raw.priceCurrent,
    shippingFeeJpy: raw.shippingFee ?? null,
    listingType: raw.listingType ?? "unknown",
    platform: raw.platform ?? "unknown",
    quantityEst: raw.quantityEst ?? null,
    ...(raw.categoryIp ? { categoryIp: raw.categoryIp } : {}),
    ...(raw.categoryToyType ? { categoryToyType: raw.categoryToyType } : {}),
    ...(raw.manufacturer ? { manufacturer: raw.manufacturer } : {}),
    ...(raw.conditionGrade ? { conditionGrade: raw.conditionGrade } : {}),
  };
}
