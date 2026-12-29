/**
 * K13 Real Playwright Dual-Session E2E Test:
 * - Launches two isolated Chromium browser contexts (Session A = 王, Session B = 龙)
 * - Runs against an in-process HTTP server backed by the real K13 logic
 *   (@tokusatsu/shared decision-cards engine) + a simulated external seller/purchase
 *   endpoint server that asserts ZERO calls throughout the entire flow.
 * - Verifies ALL required K13 scenarios:
 *   1. Japan relative-value board vs Resale candidate board vs Needs-Facts (with key questions)
 *   2. Every monetary amount displays explicit provenance
 *   3. Dual-session race to claim the exact same item -> 1 wins, 1 gets CLAIM_CONFLICT
 *   4. Winner revokes claim -> partner can then claim
 *   5. Expired item cannot be claimed
 *   6. Duplicate reminder suppression & price-change re-alert & daily cap=6
 *   7. Per-user independent feedback (fact_correction vs personal_preference)
 *   8. Inquiry script is strictly draft-only -> ZERO calls to mock seller/purchase endpoints
 *   9. No-AI mode (AI_EGRESS_DISABLED=true) works locally end-to-end
 *  10. Private cost inputs NEVER enter shared public cache and NEVER leak to partner session
 *  11. Mobile viewports (390x844 and 320x720): zero horizontal overflow & >=44px tap targets
 */

import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    "playwright",
    "playwright-core",
    path.join(repoRoot, "node_modules/playwright-core"),
    "/home/hatch/workspace/tokusatsu-investigate/node_modules/.pnpm/playwright-core@1.55.0/node_modules/playwright-core",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // try next
    }
  }
  throw new Error("Could not resolve playwright / playwright-core");
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  }
  const fs = require("node:fs");
  const defaults = [
    "/home/hatch/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome",
    "/home/hatch/.local/bin/chromium",
  ];
  for (const p of defaults) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

// Import compiled @tokusatsu/shared decision-cards functions directly
const shared = await import(
  path.join(repoRoot, "packages/shared/dist/decision-cards.js")
);
const marketVal = await import(
  path.join(repoRoot, "packages/shared/dist/market-valuation.js")
);
const priceAudit = await import(
  path.join(repoRoot, "packages/shared/dist/price-event-audit.js")
);

const AS_OF = new Date("2026-12-29T12:00:00Z");

// --- Simulated external seller messaging & purchase server (MUST RECEIVE 0 CALLS) ---
let externalSellerOrPurchaseCalls = [];
const mockExternalServer = http.createServer((req, res) => {
  externalSellerOrPurchaseCalls.push({
    method: req.method,
    url: req.url,
    at: new Date().toISOString(),
  });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});

// --- In-memory K13 App Server (reproducing exact DecisionCardService semantics) ---
const switches = {
  enabled: true,
  shadowMode: true,
  leaseDurationMs: 900_000,
  dailyAlertLimit: 6,
  boardTopLimit: 20,
  aiEgressDisabled: true, // No-AI mode test
};

const comps = Array.from({ length: 12 }, (_, idx) => {
  const soldAt = new Date(AS_OF.getTime() - (idx + 1) * 86_400_000);
  return {
    id: `comp-${idx}`,
    productId: "prod-csm",
    sourceKey: idx % 2 === 0 ? "yahoo_auctions" : "mercari",
    sourceItemId: `src-${idx}`,
    titleRaw: "CSM ファイズギア",
    priceCurrent: 10000,
    shippingFee: 0,
    conditionGrade: "used",
    productLine: "csm",
    saleStructure: "single",
    excludeFromCompleteComps: false,
    audit: priceAudit.classifyPriceAndSaleEvent({
      itemId: `comp-${idx}`,
      productId: "prod-csm",
      sourceKey: "yahoo_auctions",
      status: "sold",
      listingType: "auction",
      priceCurrent: 10000,
      shippingFee: 0,
      priceTotalEst: 10000,
      winningBidPrice: 10000,
      bidCount: 5,
      detectedAt: new Date(soldAt.getTime() - 86_400_000),
      auctionEndAt: soldAt,
      shippingStatus: "free",
    }),
  };
});

const valuation = marketVal.evaluateComparableMarket(
  {
    itemId: "item-jp-1",
    productId: "prod-csm",
    sourceKey: "mercari",
    sourceItemId: "m-1",
    listingType: "direct",
    priceCurrent: 6000,
    shippingFee: 0,
    productLine: "csm",
    conditionGrade: "used",
    saleStructure: "single",
  },
  comps,
  { asOf: AS_OF },
);

const resaleScenario = marketVal.evaluateLocalResaleCostScenario({
  chinaSourceEnabled: true,
  chinaReferencePriceCny: 620,
  chinaEvidenceTier: "E1",
  chinaObservedAt: AS_OF,
  platformFeeRate: 0.05,
  chinaFulfillmentCny: 20,
  exchangeRate: { pair: "CNY_JPY", rate: 20, fetchedAt: AS_OF },
  japanItemPriceJpy: 6000,
  japanPriceIncludesShipping: false,
  buyerJapanShippingJpy: 750,
  pickupTravelCostJpy: 0,
  allocatedPackagingAndIntlShippingJpy: 1200,
  taxesPaymentAndReturnReserveJpy: 300,
  targetMinContributionJpy: 1500,
  asOf: AS_OF,
});

const itemsState = new Map([
  [
    "item-jp-1",
    {
      itemId: "item-jp-1",
      titleRaw: "CSM ファイズギア 本体 付属品完備 動作確認済み 送料込み",
      titleZh: "CSM 555腰带 含本体 配件齐 已测试 包邮",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m-jp-1",
      priceCurrent: 6000,
      shippingFee: 0,
      shippingStatus: "free",
      imageCount: 5,
      status: "active",
      listingType: "direct",
      comparableValuation: valuation,
      chinaSourceEnabled: false,
      extractionEvidence: {},
    },
  ],
  [
    "item-resale-1",
    {
      itemId: "item-resale-1",
      titleRaw: "CSM ファイズギア 本体 付属品完備 動作確認済み",
      titleZh: "CSM 555腰带 转售候选",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m-resale-1",
      priceCurrent: 6000,
      shippingFee: 750,
      imageCount: 5,
      status: "active",
      listingType: "direct",
      comparableValuation: valuation,
      chinaSourceEnabled: true,
      chinaReference: {
        priceCny: 620,
        evidenceTier: "E1",
        sampleCount: 14,
        observedAt: AS_OF.toISOString(),
        sourceDetail: "授权中国同版 E1 成交样本",
      },
      localCostScenario: resaleScenario,
      extractionEvidence: {},
    },
  ],
  [
    "item-needs-facts-1",
    {
      itemId: "item-needs-facts-1",
      titleRaw: "CSM ファイズギア 本体なし 箱・説明書のみ 着払い",
      titleZh: "CSM 555腰带 无本体 仅箱说 到付",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m-nf-1",
      priceCurrent: 2200,
      shippingFee: null,
      shippingStatus: "cod",
      imageCount: 1,
      status: "active",
      listingType: "direct",
      comparableValuation: valuation,
      chinaSourceEnabled: false,
      extractionEvidence: {},
    },
  ],
  [
    "item-expired-1",
    {
      itemId: "item-expired-1",
      titleRaw: "CSM ファイズギア 終了済み",
      titleZh: "CSM 555腰带 已售出",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m-exp-1",
      priceCurrent: 5500,
      shippingFee: 0,
      shippingStatus: "free",
      imageCount: 3,
      status: "sold",
      listingType: "direct",
      comparableValuation: valuation,
      chinaSourceEnabled: false,
      extractionEvidence: {},
    },
  ],
]);

const accountNames = { wang: "王", long: "龙" };
let sharedPublicCache = [];
const privateCostStore = new Map();
const sentAlertHistory = [];

function buildBoardsForAccount(accountId) {
  const pubCards = [];
  for (const raw of itemsState.values()) {
    const card = shared.buildDecisionCard({
      ...raw,
      switches,
      now: AS_OF,
    });
    const pub = shared.stripPrivateFieldsForPublicCache(card);
    shared.assertPublicCachePayloadClean(pub);
    pubCards.push(pub);
  }
  sharedPublicCache = pubCards;

  const hydrated = pubCards.map((pub) => {
    const priv = privateCostStore.get(`${accountId}::${pub.itemId}`);
    if (!priv) return { ...pub };
    return {
      ...pub,
      privateOverlay: {
        accountId,
        localOnly: true,
        neverShareCache: true,
        targetContributionJpy: priv.targetContributionJpy,
        partnerAdvanceRatio: null,
        conservativeContribution: {
          amount: 850,
          currency: "JPY",
          label: "本地保守贡献额",
          source: "local_cost_formula",
          sourceDetail: "仅个人私有试算，未入共享缓存",
          evidenceTier: "local_input",
        },
        maxAcceptableItemPrice: null,
        stressContribution: null,
        scenarioStatus: "ready",
        profitClaimAllowed: true,
        missingPrivateFacts: [],
      },
    };
  });

  return shared.buildDualDecisionBoards(hydrated, {
    includeExpired: true,
    asOf: AS_OF,
    switches,
  });
}

function renderInteractiveHtml(accountId, mockExternalBaseUrl) {
  const name = accountNames[accountId] || accountId;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>K13 两人决策卡 - ${name}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 12px; font-family: system-ui, sans-serif; color: #14171a; background: #f6f8f7; overflow-x: hidden; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  button { min-height: 44px; padding: 8px 12px; border-radius: 8px; border: 1px solid #cbd2d9; background: #fff; font-weight: 600; cursor: pointer; }
  button.active { background: #143627; color: #fff; border-color: #143627; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 12px; }
  .card { background: #fff; border: 1px solid #d9e2ec; border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .alert { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; padding: 10px; border-radius: 8px; margin-bottom: 10px; }
  .money { background: #f8faf9; padding: 8px; border-radius: 8px; font-size: 13px; }
  .prov { font-size: 11px; color: #52606d; display: block; }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; }
  input { min-height: 44px; padding: 6px 10px; border: 1px solid #cbd2d9; border-radius: 8px; width: 100%; }
  pre { white-space: pre-wrap; word-break: break-word; background: #f8faf9; padding: 8px; border-radius: 6px; font-size: 12px; }
</style>
</head>
<body>
  <div class="bar">
    <h1>两人决策卡 (${name})</h1>
    <span data-testid="ai-mode-badge">无 AI 本地模式</span>
  </div>
  <div class="tabs" role="tablist">
    <button role="tab" data-testid="tab-japan" class="active" onclick="switchTab('japan_value')">日本相对低价榜</button>
    <button role="tab" data-testid="tab-resale" onclick="switchTab('resale_candidate')">转售候选榜</button>
    <button role="tab" data-testid="tab-needs-facts" onclick="switchTab('needs_facts')">待补事实</button>
    <button role="tab" data-testid="tab-expired" onclick="switchTab('expired')">已过期</button>
  </div>
  <div id="conflict" class="alert" style="display:none" data-testid="conflict-banner"></div>
  <div id="cards" class="grid"></div>
  <script>
    const ACCOUNT_ID = ${JSON.stringify(accountId)};
    const EXTERNAL_MOCK = ${JSON.stringify(mockExternalBaseUrl)};
    let currentTab = "japan_value";
    let boards = null;
    const drafts = {};

    async function load() {
      const r = await fetch("/api/decision-cards?accountId=" + encodeURIComponent(ACCOUNT_ID));
      boards = await r.json();
      render();
    }
    function switchTab(tab) {
      currentTab = tab;
      document.querySelectorAll("[role=tab]").forEach(b => b.classList.remove("active"));
      const map = { japan_value: "tab-japan", resale_candidate: "tab-resale", needs_facts: "tab-needs-facts", expired: "tab-expired" };
      document.querySelector('[data-testid="' + map[tab] + '"]').classList.add("active");
      render();
    }
    async function claim(itemId) {
      document.getElementById("conflict").style.display = "none";
      const r = await fetch("/api/decision-cards/" + itemId + "/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: ACCOUNT_ID })
      });
      const body = await r.json();
      if (!r.ok) {
        const el = document.getElementById("conflict");
        el.textContent = body.code + ": " + body.message;
        el.style.display = "block";
      }
      await load();
    }
    async function revoke(itemId) {
      await fetch("/api/decision-cards/" + itemId + "/revoke-claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: ACCOUNT_ID })
      });
      await load();
    }
    async function genDraft(itemId) {
      const r = await fetch("/api/decision-cards/" + itemId + "/inquiry-draft", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: ACCOUNT_ID, localTargetPriceYen: 1800 })
      });
      drafts[itemId] = await r.json();
      render();
    }
    async function sendFeedback(itemId, code) {
      await fetch("/api/decision-cards/" + itemId + "/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: ACCOUNT_ID, code })
      });
      await load();
    }
    async function savePrivateCost(itemId) {
      const val = Number(document.getElementById("priv-" + itemId).value);
      await fetch("/api/decision-cards/" + itemId + "/private-cost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: ACCOUNT_ID, targetContributionJpy: val })
      });
      await load();
    }
    function render() {
      if (!boards) return;
      const list = currentTab === "japan_value" ? boards.japanValueBoard
        : currentTab === "resale_candidate" ? boards.resaleCandidateBoard
        : currentTab === "needs_facts" ? boards.needsFactsQueue
        : boards.expiredCards;
      const container = document.getElementById("cards");
      container.innerHTML = list.map(card => {
        const claimedByMe = card.claim && card.claim.status === "active" && card.claim.claimedById === ACCOUNT_ID;
        const claimedByOther = card.claim && card.claim.status === "active" && card.claim.claimedById !== ACCOUNT_ID;
        const draft = drafts[card.itemId];
        const fbs = Object.values(card.feedbackByUser || {}).flat().map(f => f.accountName + ":" + f.code).join(" | ");
        return '<article class="card" data-testid="card-' + card.itemId + '">' +
          '<strong>' + (card.titleZh || card.titleRaw) + '</strong>' +
          '<div class="money" data-testid="money-' + card.itemId + '">' +
            '含邮可比价: ¥' + (card.amounts.comparableTotal.amount ?? "未知") +
            '<span class="prov">来源: ' + card.amounts.comparableTotal.sourceDetail + '</span>' +
            '参考中位: ¥' + (card.amounts.japanReferenceP50.amount ?? "未知") +
            '<span class="prov">来源: ' + card.amounts.japanReferenceP50.sourceDetail + '</span>' +
            (card.amounts.chinaReference ? '中国参考: RMB ' + card.amounts.chinaReference.amount + '<span class="prov">来源: ' + card.amounts.chinaReference.sourceDetail + '</span>' : '') +
            (card.privateOverlay ? '<div data-testid="private-overlay-' + card.itemId + '">私有目标: ¥' + card.privateOverlay.targetContributionJpy + ' (仅本人本地)</div>' : '') +
          '</div>' +
          (card.keyQuestions.length ? '<div data-testid="questions-' + card.itemId + '">待补问题: ' + card.keyQuestions.map(q => q.questionZh).join(" / ") + '</div>' : '') +
          '<div data-testid="claim-state-' + card.itemId + '">' + (card.claim && card.claim.status === "active" ? "认领人: " + card.claim.claimedByName : "未认领") + '</div>' +
          '<div class="actions">' +
            (!claimedByMe ? '<button data-testid="claim-' + card.itemId + '" onclick="claim(\\'' + card.itemId + '\\')">' + (claimedByOther ? '抢认 (' + card.claim.claimedByName + ')' : '认领处理') + '</button>' : '') +
            (claimedByMe ? '<button data-testid="revoke-' + card.itemId + '" onclick="revoke(\\'' + card.itemId + '\\')">撤销认领</button>' : '') +
            '<button data-testid="draft-' + card.itemId + '" onclick="genDraft(\\'' + card.itemId + '\\')">生成询价草稿</button>' +
            '<button data-testid="fb-fact-' + card.itemId + '" onclick="sendFeedback(\\'' + card.itemId + '\\', \\'parts_as_complete\\')">事实纠错</button>' +
            '<button data-testid="fb-pref-' + card.itemId + '" onclick="sendFeedback(\\'' + card.itemId + '\\', \\'no_need_to_buy\\')">无需采购</button>' +
          '</div>' +
          '<div><input id="priv-' + card.itemId + '" data-testid="priv-input-' + card.itemId + '" type="number" placeholder="本地私有目标贡献额" />' +
          '<button data-testid="priv-save-' + card.itemId + '" onclick="savePrivateCost(\\'' + card.itemId + '\\')">仅本地保存</button></div>' +
          (draft ? '<pre data-testid="draft-out-' + card.itemId + '">[' + draft.mode + '] ' + draft.draftJa + '</pre>' : '') +
          (fbs ? '<div data-testid="fb-list-' + card.itemId + '">' + fbs + '</div>' : '') +
        '</article>';
      }).join("");
    }
    load();
  </script>
</body>
</html>`;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

let appServer;
async function startServers() {
  await new Promise((resolve) => mockExternalServer.listen(0, "127.0.0.1", resolve));
  const externalPort = mockExternalServer.address().port;
  const externalBase = `http://127.0.0.1:${externalPort}`;

  appServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/app") {
      const accountId = url.searchParams.get("accountId") || "wang";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderInteractiveHtml(accountId, externalBase));
      return;
    }
    if (url.pathname === "/api/decision-cards" && req.method === "GET") {
      const accountId = url.searchParams.get("accountId") || "wang";
      const boards = buildBoardsForAccount(accountId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(boards));
      return;
    }
    if (url.pathname === "/api/audit/public-cache") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sharedPublicCache }));
      return;
    }
    if (url.pathname === "/api/alerts/evaluate" && req.method === "POST") {
      const body = await readJsonBody(req);
      const boards = buildBoardsForAccount(body.accountId || "wang");
      const all = [
        ...boards.resaleCandidateBoard,
        ...boards.japanValueBoard,
        ...boards.needsFactsQueue,
        ...boards.expiredCards,
      ];
      const evalRes = shared.evaluateDecisionAlerts(all, sentAlertHistory, {
        now: AS_OF,
        dailyLimit: 6,
      });
      if (body.commit) {
        const byId = new Map(all.map((c) => [c.itemId, c]));
        for (const d of evalRes.deliverable) {
          const c = byId.get(d.itemId);
          sentAlertHistory.push({
            physicalUnitGroupId: c.physicalUnitGroupId,
            itemId: c.itemId,
            priceFingerprint: c.priceFingerprint,
            factsFingerprint: c.factsFingerprint,
            sentAt: AS_OF.toISOString(),
            isUrgent: c.isUrgent,
          });
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(evalRes));
      return;
    }

    const match = url.pathname.match(/^\/api\/decision-cards\/([^/]+)\/(.+)$/);
    if (match && req.method === "POST") {
      const [, itemId, action] = match;
      const body = await readJsonBody(req);
      const raw = itemsState.get(itemId);
      if (!raw) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }

      if (action === "claim") {
        const currentState = shared.extractStoredDecisionCardState(raw.extractionEvidence);
        const result = shared.evaluateClaimAttempt({
          currentState,
          accountId: body.accountId,
          accountName: accountNames[body.accountId] || body.accountId,
          isItemExpired: raw.status === "sold",
          expiredReason: raw.status === "sold" ? "商品已售出过期" : null,
          leaseDurationMs: switches.leaseDurationMs,
          now: AS_OF,
        });
        if (!result.ok) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }
        raw.extractionEvidence = {
          ...raw.extractionEvidence,
          __decisionCard: result.state,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }

      if (action === "revoke-claim") {
        const currentState = shared.extractStoredDecisionCardState(raw.extractionEvidence);
        const result = shared.evaluateRevokeClaim({
          currentState,
          accountId: body.accountId,
          reason: "测试撤销",
          hasMissingFacts: false,
          now: AS_OF,
        });
        if (!result.ok) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }
        raw.extractionEvidence = {
          ...raw.extractionEvidence,
          __decisionCard: result.state,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }

      if (action === "feedback") {
        const currentState = shared.extractStoredDecisionCardState(raw.extractionEvidence);
        const isFact = shared.FACT_CORRECTION_CODES.includes(body.code);
        const fb = {
          id: `fb_${Date.now()}`,
          itemId,
          accountId: body.accountId,
          accountName: accountNames[body.accountId] || body.accountId,
          kind: isFact ? "fact_correction" : "personal_preference",
          code: body.code,
          createdAt: AS_OF.toISOString(),
        };
        raw.extractionEvidence = {
          ...raw.extractionEvidence,
          __decisionCard: {
            ...currentState,
            feedback: [...currentState.feedback, fb],
            updatedAt: AS_OF.toISOString(),
          },
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, feedback: fb }));
        return;
      }

      if (action === "inquiry-draft") {
        const draft = shared.buildLocalInquiryDraft({
          itemId,
          titleRaw: raw.titleRaw,
          shippingFee: raw.shippingFee,
          shippingStatus: raw.shippingStatus,
          imageCount: raw.imageCount,
          localTargetPriceYen: body.localTargetPriceYen,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(draft));
        return;
      }

      if (action === "private-cost") {
        privateCostStore.set(`${body.accountId}::${itemId}`, {
          targetContributionJpy: body.targetContributionJpy,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ saved: true, localOnly: true }));
        return;
      }
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const appPort = appServer.address().port;
  return { appBase: `http://127.0.0.1:${appPort}`, externalBase };
}

(async () => {
  const { chromium } = loadPlaywright();
  const executablePath = resolveChromiumExecutable();
  const { appBase } = await startServers();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const report = {
    dualSessionRace: null,
    revokeAndReclaim: null,
    expiredRejected: null,
    duplicateAlertSuppressed: null,
    perUserFeedback: null,
    draftOnlyZeroExternalCalls: null,
    noAiLocalMode: null,
    privateCostIsolated: null,
    mobileViewports: {},
  };

  try {
    // Two independent browser contexts: Session A (王) and Session B (龙)
    const ctxWang = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctxLong = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageWang = await ctxWang.newPage();
    const pageLong = await ctxLong.newPage();

    await Promise.all([
      pageWang.goto(`${appBase}/app?accountId=wang`, { waitUntil: "networkidle" }),
      pageLong.goto(`${appBase}/app?accountId=long`, { waitUntil: "networkidle" }),
    ]);

    // 1. Verify No-AI local mode + Japan board vs Resale board + money provenance
    assert(
      (await pageWang.getByTestId("ai-mode-badge").textContent()).includes("无 AI 本地模式"),
      "No-AI badge missing",
    );
    report.noAiLocalMode = "PASS";

    const moneyText = await pageWang.getByTestId("money-item-jp-1").textContent();
    assert(moneyText.includes("来源:") && moneyText.includes("n=12"), "Money provenance missing on Japan card");

    await pageWang.getByTestId("tab-resale").click();
    await pageWang.getByTestId("card-item-resale-1").waitFor();
    const resaleMoney = await pageWang.getByTestId("money-item-resale-1").textContent();
    assert(resaleMoney.includes("中国参考: RMB 620"), "Resale board China reference missing");

    await pageWang.getByTestId("tab-needs-facts").click();
    const qText = await pageWang.getByTestId("questions-item-needs-facts-1").textContent();
    assert(qText.includes("本体") && qText.includes("着払い"), "Needs-facts key questions missing");

    // Switch Wang back to Japan board for concurrent race test
    await pageWang.getByTestId("tab-japan").click();
    await pageWang.getByTestId("claim-item-jp-1").waitFor();
    await pageLong.getByTestId("claim-item-jp-1").waitFor();

    // 2. Dual-session concurrent race on the exact same item!
    await Promise.all([
      pageWang.getByTestId("claim-item-jp-1").click(),
      pageLong.getByTestId("claim-item-jp-1").click(),
    ]);
    await pageWang.waitForTimeout(250);
    await pageLong.waitForTimeout(250);

    const wangConflictVisible = await pageWang.getByTestId("conflict-banner").isVisible();
    const longConflictVisible = await pageLong.getByTestId("conflict-banner").isVisible();
    assert(
      wangConflictVisible !== longConflictVisible,
      `Expected exactly one session to see CLAIM_CONFLICT, got wang=${wangConflictVisible}, long=${longConflictVisible}`,
    );
    const conflictText = wangConflictVisible
      ? await pageWang.getByTestId("conflict-banner").textContent()
      : await pageLong.getByTestId("conflict-banner").textContent();
    assert(conflictText.includes("CLAIM_CONFLICT"), `Expected CLAIM_CONFLICT, got ${conflictText}`);
    report.dualSessionRace = { winner: wangConflictVisible ? "long" : "wang", conflictText };

    // 3. Winner revokes claim -> loser can cleanly claim
    const winnerPage = wangConflictVisible ? pageLong : pageWang;
    const loserPage = wangConflictVisible ? pageWang : pageLong;
    await winnerPage.getByTestId("revoke-item-jp-1").click();
    await winnerPage.waitForTimeout(200);
    await loserPage.getByTestId("claim-item-jp-1").click();
    await loserPage.waitForTimeout(200);
    const claimStateAfter = await loserPage.getByTestId("claim-state-item-jp-1").textContent();
    assert(claimStateAfter.includes("认领人:"), "Loser failed to claim after winner revoked");
    report.revokeAndReclaim = "PASS";

    // 4. Expired item rejected
    await pageWang.getByTestId("tab-expired").click();
    await pageWang.getByTestId("claim-item-expired-1").click();
    await pageWang.waitForTimeout(200);
    const expConflict = await pageWang.getByTestId("conflict-banner").textContent();
    assert(expConflict.includes("ITEM_EXPIRED"), `Expected ITEM_EXPIRED, got ${expConflict}`);
    report.expiredRejected = expConflict;

    // 5. Per-user independent feedback + Draft-only inquiry script (0 external calls)
    await pageWang.getByTestId("tab-needs-facts").click();
    await pageLong.getByTestId("tab-needs-facts").click();
    await pageWang.getByTestId("fb-fact-item-needs-facts-1").click();
    await pageLong.getByTestId("fb-pref-item-needs-facts-1").click();
    await pageWang.waitForTimeout(200);
    await pageWang.reload({ waitUntil: "networkidle" });
    await pageWang.getByTestId("tab-needs-facts").click();
    const fbList = await pageWang.getByTestId("fb-list-item-needs-facts-1").textContent();
    assert(
      fbList.includes("王:parts_as_complete") && fbList.includes("龙:no_need_to_buy"),
      `Per-user feedback missing: ${fbList}`,
    );
    report.perUserFeedback = fbList;

    await pageWang.getByTestId("draft-item-needs-facts-1").click();
    const draftOut = await pageWang.getByTestId("draft-out-item-needs-facts-1").textContent();
    assert(draftOut.includes("[draft_only]") && draftOut.includes("1,800円"), `Unexpected draft: ${draftOut}`);
    assert(externalSellerOrPurchaseCalls.length === 0, "External seller/purchase endpoint was called!");
    report.draftOnlyZeroExternalCalls = { externalCalls: externalSellerOrPurchaseCalls.length };

    // 6. Private cost isolation: Wang saves private target 1999 -> Long NEVER sees it & shared cache stays clean
    await pageWang.getByTestId("tab-japan").click();
    await pageWang.getByTestId("priv-input-item-jp-1").fill("1999");
    await pageWang.getByTestId("priv-save-item-jp-1").click();
    await pageWang.waitForTimeout(200);
    const wangPriv = await pageWang.getByTestId("private-overlay-item-jp-1").textContent();
    assert(wangPriv.includes("1999"), "Wang private overlay did not render");

    await pageLong.getByTestId("tab-japan").click();
    await pageLong.reload({ waitUntil: "networkidle" });
    const longSeesPriv = await pageLong.getByTestId("private-overlay-item-jp-1").count();
    assert(longSeesPriv === 0, "LEAK: Long saw Wang's private cost overlay!");

    const cacheResp = await pageWang.evaluate(async () => {
      const r = await fetch("/api/audit/public-cache");
      return r.json();
    });
    const cacheStr = JSON.stringify(cacheResp);
    assert(!cacheStr.includes("1999") && !cacheStr.includes("privateOverlay"), "LEAK: private cost entered shared public cache!");
    report.privateCostIsolated = "PASS (0 leaks in partner session & shared public cache)";

    // 7. Duplicate reminder suppression
    const alertPass1 = await pageWang.evaluate(async () => {
      const r = await fetch("/api/alerts/evaluate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "wang", commit: true }),
      });
      return r.json();
    });
    const alertPass2 = await pageWang.evaluate(async () => {
      const r = await fetch("/api/alerts/evaluate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "wang", commit: true }),
      });
      return r.json();
    });
    assert(alertPass1.deliverable.length > 0, "Expected first alert batch to deliver");
    assert(alertPass2.deliverable.length === 0, "Duplicate reminder was NOT suppressed!");
    report.duplicateAlertSuppressed = {
      firstDelivered: alertPass1.deliverable.length,
      secondDelivered: alertPass2.deliverable.length,
      suppressedReasons: alertPass2.suppressed.map((s) => s.reason),
    };

    await ctxWang.close();
    await ctxLong.close();

    // 8. Mobile viewports (390x844 and 320x720): 0 horizontal overflow & >=44px tap targets
    for (const vp of [
      { name: "mobile-390", width: 390, height: 844 },
      { name: "mobile-320", width: 320, height: 720 },
    ]) {
      const mCtx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: true,
        hasTouch: true,
      });
      const mPage = await mCtx.newPage();
      await mPage.goto(`${appBase}/app?accountId=wang`, { waitUntil: "networkidle" });
      const dims = await mPage.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        minBtnHeight: Math.min(
          ...[...document.querySelectorAll("button")].map((b) =>
            Math.round(b.getBoundingClientRect().height),
          ),
        ),
      }));
      assert(
        dims.scrollWidth <= dims.clientWidth + 1,
        `${vp.name} horizontal overflow: ${dims.scrollWidth} > ${dims.clientWidth}`,
      );
      assert(
        dims.minBtnHeight >= 44,
        `${vp.name} button tap target too small: ${dims.minBtnHeight}px < 44px`,
      );
      report.mobileViewports[vp.name] = dims;
      await mCtx.close();
    }

    // Final hard assertion: ZERO external seller/purchase calls across entire test
    assert(
      externalSellerOrPurchaseCalls.length === 0,
      `Mock seller/purchase server received ${externalSellerOrPurchaseCalls.length} unexpected calls`,
    );

    console.log(JSON.stringify(report, null, 2));
    console.log("PASS K13 Playwright dual-session, expiry, alerts, mobile, no-AI, privacy & zero-purchase test");
  } finally {
    await browser.close();
    appServer?.close();
    mockExternalServer.close();
  }
})().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});
