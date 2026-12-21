import { calculateBill, type BillCalculationResult } from "@/lib/bill/calculate";
import type { ParsedReceiptItem } from "@/lib/bill/receipt";
import type { CreateBillRoomPayload } from "@/components/client/api";
import {
  buildSignalQuestionPayload,
  createDraftQuestion,
  validateSignalDraft,
  type QuestionDraft,
  type SignalFieldErrors,
} from "@/components/client/signal-form";
import {
  EXPECTED_TOTAL_MAX,
  ITEM_NAME_MAX_LENGTH,
  ITEM_PRICE_MAX,
  ITEM_PRICE_MIN,
  MAX_BILL_ITEMS,
  MEMBER_NAME_MAX_LENGTH,
  MIN_BILL_MEMBERS,
  MIN_QUESTION_MEMBERS,
  ROOM_NAME_MAX_LENGTH,
  SERVICE_FEE_MAX,
  SERVICE_FEE_MIN,
  SHARE_WEIGHT_MAX,
  SHARE_WEIGHT_MIN,
} from "@/lib/validation/room";

export type BillSplitMode = "equal" | "ratio";

export interface BillMemberDraft {
  id: string;
  name: string;
}

export interface BillItemDraft {
  id: string;
  name: string;
  price: number;
  splitMode: BillSplitMode;
  weights: Record<string, number>;
}

/** 差額處理：付款人吸收、補到沒有缺額、被捨去的人都多付，或逐人自訂。 */
export type BillRoundUpMode = "payer" | "fill" | "all" | "custom";

export interface BillDraft {
  name: string;
  items: BillItemDraft[];
  members: BillMemberDraft[];
  payerId: string | null;
  /** 差額處理的方式。 */
  roundUpMode: BillRoundUpMode;
  /** 只有 roundUpMode 是 custom 時才用，逐人指定多付的成員。 */
  roundUpMemberIds: string[];
  serviceFeeEnabled: boolean;
  serviceFeeText: string;
  signalEnabled: boolean;
  questions: QuestionDraft[];
  paymentEnabled: boolean;
  bankCode: string;
  account: string;
  /** 匯入收據時帶入的收據總額，用於比對品項加總是否一致。 */
  receiptTotal: number | null;
}

export interface BillFieldErrors {
  name?: string;
  items?: string;
  members?: string;
  payer?: string;
  split?: Record<string, string>;
  serviceFee?: string;
  signal?: SignalFieldErrors | { members?: string };
  payment?: { bankCode?: string; account?: string; form?: string };
}

export const RECEIPT_PROMPT = `請把這張收據的品項與價格整理成 JSON，不要加任何說明文字。
格式：
{"items":[{"name":"品項名稱","price":整數元}],"total":收據總額整數}
價格與總額只填整數元；如果收據沒有總額，請省略 total。
引號一律用英文的直引號 "，不要用中文的彎引號 “ ”。`;

const INTEGER_PATTERN = /^[0-9]+$/;
const BANK_CODE_PATTERN = /^[0-9]{3}$/;
const BANK_ACCOUNT_PATTERN = /^[0-9]{4,20}$/;

export type BillNavStep =
  | "type"
  | "bill-items"
  | "bill-members"
  | "bill-split"
  | "bill-options";

export function isBillStep(value: string | null): value is Exclude<BillNavStep, "type"> {
  return (
    value === "bill-items" ||
    value === "bill-members" ||
    value === "bill-split" ||
    value === "bill-options"
  );
}

/** 依既有 ID 清單推導下一個數字序號，避免從暫存還原後產生重複 ID。 */
export function getNextDraftSeq(
  entries: ReadonlyArray<{ id: string }>,
  prefix: string,
  minSeq = 1,
): number {
  let maxSeq = minSeq - 1;
  for (const entry of entries) {
    if (!entry.id.startsWith(prefix)) {
      continue;
    }
    const suffix = entry.id.slice(prefix.length);
    if (!INTEGER_PATTERN.test(suffix)) {
      continue;
    }
    const num = Number(suffix);
    if (Number.isSafeInteger(num) && num > maxSeq) {
      maxSeq = num;
    }
  }
  return maxSeq + 1;
}

/**
 * 決定分帳步驟切換方式與新的步驟紀錄堆疊。
 * 只有上一筆歷史紀錄確定是目標步驟時才用 back()，其餘跳轉改用 replace() 避免退錯頁。
 */
export function resolveBillNavigation(
  stack: ReadonlyArray<BillNavStep>,
  currentStep: BillNavStep,
  nextStep: BillNavStep,
  mode: "forward" | "back",
): { method: "push" | "back" | "replace"; nextStack: BillNavStep[] } {
  if (mode === "forward") {
    const base = stack.length > 0 ? [...stack] : [currentStep];
    base.push(nextStep);
    return { method: "push", nextStack: base };
  }
  if (stack.length >= 2 && stack[stack.length - 2] === nextStep) {
    return { method: "back", nextStack: stack.slice(0, -1) };
  }
  return {
    method: "replace",
    nextStack: nextStep === "type" ? [] : [nextStep],
  };
}

/** 在瀏覽器 popstate 後同步分帳步驟紀錄堆疊。 */
export function syncBillStepStackOnPopState(
  stack: ReadonlyArray<BillNavStep>,
  poppedStep: BillNavStep | null,
): BillNavStep[] {
  if (!poppedStep || poppedStep === "type") {
    return [];
  }
  if (stack.length > 0 && stack[stack.length - 1] === poppedStep) {
    return [...stack];
  }
  for (let idx = stack.length - 2; idx >= 0; idx -= 1) {
    if (stack[idx] === poppedStep) {
      return stack.slice(0, idx + 1);
    }
  }
  return [poppedStep];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 驗證並還原暫存的分帳草稿；格式不符時回傳 null。 */
export function parseBillDraft(raw: unknown): BillDraft | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  if (
    typeof raw.name !== "string" ||
    !Array.isArray(raw.items) ||
    !Array.isArray(raw.members) ||
    typeof raw.serviceFeeEnabled !== "boolean" ||
    typeof raw.serviceFeeText !== "string" ||
    typeof raw.signalEnabled !== "boolean" ||
    !Array.isArray(raw.questions) ||
    typeof raw.paymentEnabled !== "boolean" ||
    typeof raw.bankCode !== "string" ||
    typeof raw.account !== "string"
  ) {
    return null;
  }

  const members: BillMemberDraft[] = [];
  const memberIds = new Set<string>();
  for (const entry of raw.members) {
    if (!isPlainRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") {
      return null;
    }
    if (!entry.id || memberIds.has(entry.id)) {
      return null;
    }
    memberIds.add(entry.id);
    members.push({ id: entry.id, name: entry.name });
  }

  const items: BillItemDraft[] = [];
  const itemIds = new Set<string>();
  for (const entry of raw.items) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.price !== "number" ||
      !Number.isSafeInteger(entry.price) ||
      entry.price < 0 ||
      (entry.splitMode !== "equal" && entry.splitMode !== "ratio") ||
      !isPlainRecord(entry.weights)
    ) {
      return null;
    }
    if (!entry.id || itemIds.has(entry.id)) {
      return null;
    }
    itemIds.add(entry.id);
    const weights: Record<string, number> = {};
    for (const [memberId, weight] of Object.entries(entry.weights)) {
      if (typeof weight === "number" && Number.isFinite(weight) && weight >= 0) {
        weights[memberId] = Math.round(weight);
      }
    }
    items.push({
      id: entry.id,
      name: entry.name,
      price: entry.price,
      splitMode: entry.splitMode,
      weights,
    });
  }

  const questions: QuestionDraft[] = [];
  for (const entry of raw.questions) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.id !== "string" ||
      !(entry.templateId === null || typeof entry.templateId === "string") ||
      !(entry.templateDefaultPct === null || typeof entry.templateDefaultPct === "number") ||
      typeof entry.text !== "string" ||
      (entry.thresholdMode !== "pct" && entry.thresholdMode !== "votes") ||
      typeof entry.thresholdPct !== "number" ||
      !Number.isFinite(entry.thresholdPct) ||
      typeof entry.requiredVotes !== "number" ||
      !Number.isFinite(entry.requiredVotes)
    ) {
      return null;
    }
    questions.push({
      id: entry.id,
      templateId: entry.templateId,
      templateDefaultPct: entry.templateDefaultPct,
      text: entry.text,
      thresholdMode: entry.thresholdMode,
      thresholdPct: entry.thresholdPct,
      requiredVotes: entry.requiredVotes,
    });
  }

  const payerId =
    raw.payerId === null
      ? null
      : typeof raw.payerId === "string" && memberIds.has(raw.payerId)
        ? raw.payerId
        : (members[0]?.id ?? null);

  const receiptTotal =
    raw.receiptTotal === null || raw.receiptTotal === undefined
      ? null
      : typeof raw.receiptTotal === "number" && Number.isFinite(raw.receiptTotal)
        ? raw.receiptTotal
        : null;

  const roundUpMemberIds = Array.isArray(raw.roundUpMemberIds)
    ? raw.roundUpMemberIds.filter(
        (id): id is string =>
          typeof id === "string" && memberIds.has(id) && id !== payerId,
      )
    : [];

  const roundUpMode: BillRoundUpMode =
    raw.roundUpMode === "fill" || raw.roundUpMode === "all" || raw.roundUpMode === "custom"
      ? raw.roundUpMode
      : roundUpMemberIds.length > 0
        ? "custom"
        : "payer";

  return {
    name: raw.name,
    items,
    members,
    payerId,
    roundUpMode,
    roundUpMemberIds: Array.from(new Set(roundUpMemberIds)),
    serviceFeeEnabled: raw.serviceFeeEnabled,
    serviceFeeText: raw.serviceFeeText,
    signalEnabled: raw.signalEnabled,
    questions: questions.length > 0 ? questions : [createDraftQuestion("bq-1")],
    paymentEnabled: raw.paymentEnabled,
    bankCode: raw.bankCode,
    account: raw.account,
    receiptTotal,
  };
}

export function createDefaultBillDraft(): BillDraft {
  return {
    name: "",
    items: [],
    members: [],
    payerId: null,
    roundUpMode: "payer",
    roundUpMemberIds: [],
    serviceFeeEnabled: false,
    serviceFeeText: "10",
    signalEnabled: false,
    questions: [createDraftQuestion("bq-1")],
    paymentEnabled: false,
    bankCode: "",
    account: "",
    receiptTotal: null,
  };
}

/** 驗證新增品項的名稱、整數價格與筆數上限。 */
export function validateBillItemInput(
  rawName: string,
  rawPrice: string,
  currentCount: number,
): { ok: true; name: string; price: number } | { ok: false; message: string } {
  if (currentCount >= MAX_BILL_ITEMS) {
    return { ok: false, message: `最多 ${MAX_BILL_ITEMS} 筆` };
  }

  const name = rawName.trim();
  if (name.length === 0) {
    return { ok: false, message: "填品項名稱" };
  }
  if (name.length > ITEM_NAME_MAX_LENGTH) {
    return { ok: false, message: `最多 ${ITEM_NAME_MAX_LENGTH} 字` };
  }

  const priceText = rawPrice.trim();
  if (!INTEGER_PATTERN.test(priceText)) {
    return { ok: false, message: `${ITEM_PRICE_MIN} 到 ${ITEM_PRICE_MAX} 的整數` };
  }
  const price = Number(priceText);
  if (
    !Number.isSafeInteger(price) ||
    price < ITEM_PRICE_MIN ||
    price > ITEM_PRICE_MAX
  ) {
    return { ok: false, message: `${ITEM_PRICE_MIN} 到 ${ITEM_PRICE_MAX} 的整數` };
  }

  return { ok: true, name, price };
}

/** 驗證新增名單成員的名字長度、重複與上限。 */
export function validateBillMemberInput(
  rawName: string,
  existingMembers: ReadonlyArray<BillMemberDraft>,
): { ok: true; name: string } | { ok: false; message: string } {
  if (existingMembers.length >= EXPECTED_TOTAL_MAX) {
    return { ok: false, message: `最多 ${EXPECTED_TOTAL_MAX} 人` };
  }

  const name = rawName.trim();
  if (name.length === 0) {
    return { ok: false, message: "填名字" };
  }
  if (name.length > MEMBER_NAME_MAX_LENGTH) {
    return { ok: false, message: `最多 ${MEMBER_NAME_MAX_LENGTH} 字` };
  }
  if (existingMembers.some((member) => member.name === name)) {
    return { ok: false, message: "換一個名字" };
  }

  return { ok: true, name };
}

/** 建立預設全部人平分（weight = 1）的品項草稿。 */
export function createBillItemDraft(
  id: string,
  name: string,
  price: number,
  members: ReadonlyArray<BillMemberDraft>,
): BillItemDraft {
  const weights: Record<string, number> = {};
  for (const member of members) {
    weights[member.id] = 1;
  }
  return {
    id,
    name,
    price,
    splitMode: "equal",
    weights,
  };
}

/** 新增成員並同步在既有品項中預設納入平分（weight = 1）。 */
export function addBillMemberDraft(
  draft: BillDraft,
  id: string,
  name: string,
): BillDraft {
  const nextMembers = [...draft.members, { id, name }];
  const nextPayerId = draft.payerId ?? id;
  const nextItems = draft.items.map((item) => ({
    ...item,
    weights: { ...item.weights, [id]: 1 },
  }));
  return {
    ...draft,
    members: nextMembers,
    payerId: nextPayerId,
    items: nextItems,
  };
}

/** 移除成員並同步從既有品項份數移除；若移除的是付款人則改指派第一位成員。 */
export function removeBillMemberDraft(
  draft: BillDraft,
  memberId: string,
): BillDraft {
  const nextMembers = draft.members.filter((member) => member.id !== memberId);
  const nextPayerId =
    draft.payerId === memberId ? (nextMembers[0]?.id ?? null) : draft.payerId;
  const nextItems = draft.items.map((item) => {
    const nextWeights = { ...item.weights };
    delete nextWeights[memberId];
    return { ...item, weights: nextWeights };
  });
  return {
    ...draft,
    members: nextMembers,
    payerId: nextPayerId,
    roundUpMemberIds: draft.roundUpMemberIds.filter(
      (id) => id !== memberId && id !== nextPayerId,
    ),
    items: nextItems,
  };
}

/** 改差額處理的方式。選「自訂」以外的方式時，清掉逐人指定的名單。 */
export function setBillRoundUpMode(
  draft: BillDraft,
  mode: Exclude<BillRoundUpMode, "custom">,
): BillDraft {
  return { ...draft, roundUpMode: mode, roundUpMemberIds: [] };
}

/** 照目前的差額處理方式，算出實際多付（無條件進位）的成員 ID。 */
export function resolveBillRoundUpMemberIds(
  draft: BillDraft,
  summary: BillCalculationResult,
): string[] {
  if (draft.roundUpMode === "fill") {
    return summary.roundUpFillMemberIds;
  }
  if (draft.roundUpMode === "all") {
    return summary.roundUpEligibleMemberIds;
  }
  if (draft.roundUpMode === "custom") {
    const eligible = new Set(summary.roundUpEligibleMemberIds);
    return draft.roundUpMemberIds.filter((id) => eligible.has(id));
  }
  return [];
}

/** 逐人切換是否多付，切換後方式變成自訂。付款人不可切換。 */
export function toggleBillMemberRoundUp(
  draft: BillDraft,
  memberId: string,
  currentIds: ReadonlyArray<string>,
): BillDraft {
  if (draft.payerId === memberId) {
    return draft;
  }
  const exists = currentIds.includes(memberId);
  return {
    ...draft,
    roundUpMode: "custom",
    roundUpMemberIds: exists
      ? currentIds.filter((id) => id !== memberId)
      : [...currentIds, memberId],
  };
}

function runBillCalculation(
  draft: BillDraft,
  roundUpMemberIds: ReadonlyArray<string>,
): BillCalculationResult {
  const feeRes = parseServiceFeePct(draft.serviceFeeEnabled, draft.serviceFeeText);
  return calculateBill({
    memberIds: draft.members.map((member) => member.id),
    payerMemberId: draft.payerId,
    serviceFeePct: feeRes.ok ? feeRes.value : 0,
    roundUpMemberIds,
    items: draft.items.map((item) => ({
      id: item.id,
      price: item.price,
      shares: draft.members.map((member) => ({
        memberId: member.id,
        weight: item.weights[member.id] ?? 0,
      })),
    })),
  });
}

/** 計算整個草稿帳單（含服務費、差額處理與付款人差額）。 */
export function calculateBillDraftSummary(
  draft: BillDraft,
): BillCalculationResult | null {
  if (draft.members.length === 0) {
    return null;
  }
  for (const item of draft.items) {
    const totalWeight = draft.members.reduce(
      (sum, member) => sum + (item.weights[member.id] ?? 0),
      0,
    );
    if (totalWeight <= 0) {
      return null;
    }
  }
  const first = runBillCalculation(
    draft,
    draft.roundUpMode === "custom" ? draft.roundUpMemberIds : [],
  );
  if (draft.roundUpMode === "fill" || draft.roundUpMode === "all") {
    return runBillCalculation(draft, resolveBillRoundUpMemberIds(draft, first));
  }
  return first;
}

/** 切換單一品項在平分與按比例之間的模式；切回平分時有份數者正規化為 1。 */
export function toggleBillItemMode(item: BillItemDraft): BillItemDraft {
  if (item.splitMode === "equal") {
    return {
      ...item,
      splitMode: "ratio",
    };
  }
  const normalizedWeights: Record<string, number> = {};
  for (const [memberId, weight] of Object.entries(item.weights)) {
    normalizedWeights[memberId] = weight > 0 ? 1 : 0;
  }
  return {
    ...item,
    splitMode: "equal",
    weights: normalizedWeights,
  };
}

export function toggleBillItemEqualMember(
  item: BillItemDraft,
  memberId: string,
): BillItemDraft {
  const current = item.weights[memberId] ?? 0;
  return {
    ...item,
    weights: {
      ...item.weights,
      [memberId]: current > 0 ? 0 : 1,
    },
  };
}

export function setBillItemRatioWeight(
  item: BillItemDraft,
  memberId: string,
  nextWeight: number,
): BillItemDraft {
  const clamped = Math.max(
    SHARE_WEIGHT_MIN,
    Math.min(SHARE_WEIGHT_MAX, Math.round(nextWeight)),
  );
  return {
    ...item,
    weights: {
      ...item.weights,
      [memberId]: clamped,
    },
  };
}

/** 套用收據解析結果至品項清單；超過筆數上限時不變更原清單。 */
export function applyReceiptItemsToDraft(
  draft: BillDraft,
  parsedItems: ReadonlyArray<ParsedReceiptItem>,
  receiptTotal: number | null,
  mode: "replace" | "append",
  createItemId: () => string,
): { ok: true; draft: BillDraft } | { ok: false; message: string } {
  const nextCount =
    mode === "replace"
      ? parsedItems.length
      : draft.items.length + parsedItems.length;
  if (nextCount > MAX_BILL_ITEMS) {
    return { ok: false, message: `最多 ${MAX_BILL_ITEMS} 筆` };
  }

  const created = parsedItems.map((entry) =>
    createBillItemDraft(createItemId(), entry.name, entry.price, draft.members),
  );
  const nextItems =
    mode === "replace" ? created : [...draft.items, ...created];

  return {
    ok: true,
    draft: {
      ...draft,
      items: nextItems,
      receiptTotal: mode === "replace" ? receiptTotal : (receiptTotal ?? draft.receiptTotal),
    },
  };
}

/** 計算草稿品項加總。 */
export function sumBillItems(items: ReadonlyArray<BillItemDraft>): number {
  return items.reduce((sum, item) => sum + item.price, 0);
}

/**
 * 計算單一品項各成員預覽金額（重用後端 calculateBill）。
 * 若所有人份數總和為 0 則回傳 null，讓畫面保留錯誤提示而不拋出例外。
 */
export function calculateBillDraftItemShares(
  item: BillItemDraft,
  members: ReadonlyArray<BillMemberDraft>,
  payerId: string | null,
): Record<string, number> | null {
  const totalWeight = members.reduce(
    (sum, member) => sum + (item.weights[member.id] ?? 0),
    0,
  );
  if (totalWeight <= 0 || members.length === 0) {
    return null;
  }

  const result = calculateBill({
    memberIds: members.map((member) => member.id),
    payerMemberId: payerId,
    serviceFeePct: 0,
    items: [
      {
        id: item.id,
        price: item.price,
        shares: members.map((member) => ({
          memberId: member.id,
          weight: item.weights[member.id] ?? 0,
        })),
      },
    ],
  });

  return result.items[0]?.shares ?? null;
}

/** 解析服務費百分比文字，必須為 0 到 100 且最多兩位小數。 */
export function parseServiceFeePct(
  enabled: boolean,
  rawText: string,
): { ok: true; value: number } | { ok: false; message: string } {
  if (!enabled) {
    return { ok: true, value: 0 };
  }
  const trimmed = rawText.trim();
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(trimmed)) {
    return { ok: false, message: "0 到 100，最多兩位小數" };
  }
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    parsed < SERVICE_FEE_MIN ||
    parsed > SERVICE_FEE_MAX
  ) {
    return { ok: false, message: "0 到 100，最多兩位小數" };
  }
  return { ok: true, value: parsed };
}

/** 驗證付款資訊：兩欄一起填寫或一起空白，格式須符合 3 碼代碼與 4 到 20 碼帳號。 */
export function validatePaymentFields(
  enabled: boolean,
  rawBankCode: string,
  rawAccount: string,
):
  | { ok: true; payment: { bankCode: string; account: string } | null }
  | { ok: false; errors: { bankCode?: string; account?: string; form?: string } } {
  if (!enabled) {
    return { ok: true, payment: null };
  }

  const bankCode = rawBankCode.trim();
  const account = rawAccount.trim();
  if (bankCode.length === 0 && account.length === 0) {
    return { ok: true, payment: null };
  }

  const errors: { bankCode?: string; account?: string; form?: string } = {};
  if (bankCode.length === 0) {
    errors.bankCode = "填 3 位數字";
  } else if (!BANK_CODE_PATTERN.test(bankCode)) {
    errors.bankCode = "銀行代碼要 3 位數字";
  }

  if (account.length === 0) {
    errors.account = "填 4 到 20 位數字";
  } else if (!BANK_ACCOUNT_PATTERN.test(account)) {
    errors.account = "帳號要 4 到 20 位數字";
  }

  if (errors.bankCode || errors.account) {
    return { ok: false, errors };
  }

  return { ok: true, payment: { bankCode, account } };
}

export function validateBillDraft(draft: BillDraft): BillFieldErrors | null {
  const errors: BillFieldErrors = {};
  const trimmedName = draft.name.trim();

  if (trimmedName.length === 0) {
    errors.name = "填房間名稱";
  } else if (trimmedName.length > ROOM_NAME_MAX_LENGTH) {
    errors.name = `最多 ${ROOM_NAME_MAX_LENGTH} 字`;
  }

  if (draft.items.length > MAX_BILL_ITEMS) {
    errors.items = `最多 ${MAX_BILL_ITEMS} 筆`;
  }

  if (draft.members.length < MIN_BILL_MEMBERS) {
    errors.members = `至少 ${MIN_BILL_MEMBERS} 人`;
  } else if (draft.members.length > EXPECTED_TOTAL_MAX) {
    errors.members = `最多 ${EXPECTED_TOTAL_MAX} 人`;
  } else {
    const seen = new Set<string>();
    for (const member of draft.members) {
      if (member.name.trim().length === 0 || member.name.trim().length > MEMBER_NAME_MAX_LENGTH) {
        errors.members = `名字 1 到 ${MEMBER_NAME_MAX_LENGTH} 字`;
        break;
      }
      if (seen.has(member.name)) {
        errors.members = "換一個名字";
        break;
      }
      seen.add(member.name);
    }
  }

  if (
    draft.members.length >= MIN_BILL_MEMBERS &&
    (!draft.payerId || !draft.members.some((member) => member.id === draft.payerId))
  ) {
    errors.payer = "選一位付款人";
  }

  const splitErrors: Record<string, string> = {};
  for (const item of draft.items) {
    const totalWeight = draft.members.reduce(
      (sum, member) => sum + (item.weights[member.id] ?? 0),
      0,
    );
    if (draft.members.length > 0 && totalWeight <= 0) {
      splitErrors[item.id] = "至少要有一個人";
    }
  }
  if (Object.keys(splitErrors).length > 0) {
    errors.split = splitErrors;
  }

  const feeRes = parseServiceFeePct(draft.serviceFeeEnabled, draft.serviceFeeText);
  if (!feeRes.ok) {
    errors.serviceFee = feeRes.message;
  }

  if (draft.signalEnabled) {
    if (draft.members.length < MIN_QUESTION_MEMBERS) {
      errors.signal = { members: `至少 ${MIN_QUESTION_MEMBERS} 人才能加匿名投票` };
    } else {
      const qErrors = validateSignalDraft(
        draft.name,
        draft.members.length,
        draft.questions,
      );
      if (qErrors) {
        const withoutRoomFields: SignalFieldErrors = {
          form: qErrors.form,
          questions: qErrors.questions,
        };
        if (
          withoutRoomFields.form ||
          Object.keys(withoutRoomFields.questions).length > 0
        ) {
          errors.signal = withoutRoomFields;
        }
      }
    }
  }

  const paymentRes = validatePaymentFields(
    draft.paymentEnabled,
    draft.bankCode,
    draft.account,
  );
  if (!paymentRes.ok) {
    errors.payment = paymentRes.errors;
  }

  const hasError =
    Boolean(errors.name) ||
    Boolean(errors.items) ||
    Boolean(errors.members) ||
    Boolean(errors.payer) ||
    Boolean(errors.split) ||
    Boolean(errors.serviceFee) ||
    Boolean(errors.signal) ||
    Boolean(errors.payment);

  return hasError ? errors : null;
}

/** 組成符合 POST /api/rooms 規格的分帳房間 payload。 */
export function buildCreateBillRoomPayload(draft: BillDraft): CreateBillRoomPayload {
  const payerIndex = Math.max(
    0,
    draft.members.findIndex((member) => member.id === draft.payerId),
  );
  const feeRes = parseServiceFeePct(draft.serviceFeeEnabled, draft.serviceFeeText);
  const paymentRes = validatePaymentFields(
    draft.paymentEnabled,
    draft.bankCode,
    draft.account,
  );
  const summary = calculateBillDraftSummary(draft);
  const eligibleSet = new Set(summary?.roundUpEligibleMemberIds ?? []);
  const roundUpSet = new Set(
    summary ? resolveBillRoundUpMemberIds(draft, summary) : [],
  );

  return {
    type: "bill",
    name: draft.name.trim(),
    members: draft.members.map((member) => {
      const roundUp =
        member.id !== draft.payerId &&
        eligibleSet.has(member.id) &&
        roundUpSet.has(member.id);
      return roundUp ? { name: member.name.trim(), roundUp: true } : { name: member.name.trim() };
    }),
    payerIndex,
    items: draft.items.map((item) => ({
      name: item.name.trim(),
      price: item.price,
      splitMode: item.splitMode,
      weights: draft.members.map((member) => item.weights[member.id] ?? 0),
    })),
    serviceFeePct: feeRes.ok ? feeRes.value : 0,
    payment: paymentRes.ok ? paymentRes.payment : null,
    questions: draft.signalEnabled
      ? draft.questions.map(buildSignalQuestionPayload)
      : [],
  };
}
