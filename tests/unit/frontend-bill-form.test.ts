import { describe, expect, it } from "vitest";
import {
  addBillMemberDraft,
  applyReceiptItemsToDraft,
  buildCreateBillRoomPayload,
  calculateBillDraftItemShares,
  calculateBillDraftSummary,
  createBillItemDraft,
  createDefaultBillDraft,
  getNextDraftSeq,
  parseBillDraft,
  removeBillMemberDraft,
  resolveBillNavigation,
  setBillItemRatioWeight,
  syncBillStepStackOnPopState,
  toggleBillItemEqualMember,
  toggleBillItemMode,
  resolveBillRoundUpMemberIds,
  setBillRoundUpMode,
  toggleBillMemberRoundUp,
  validateBillDraft,
  validateBillItemInput,
  validateBillMemberInput,
  validatePaymentFields,
} from "@/components/client/bill-form";
import { parseReceiptInput } from "@/lib/bill/receipt";
import { createBillRoomSchema } from "@/lib/validation/room";

describe("分帳建房表單邏輯", () => {
  it("品項驗證擋下空白名稱、負數、小數、文字與超額價格", () => {
    expect(validateBillItemInput(" ", "100", 0).ok).toBe(false);
    expect(validateBillItemInput("飲料", "-5", 0).ok).toBe(false);
    expect(validateBillItemInput("飲料", "12.5", 0).ok).toBe(false);
    expect(validateBillItemInput("飲料", "abc", 0).ok).toBe(false);
    expect(validateBillItemInput("飲料", "100001", 0).ok).toBe(false);
    expect(validateBillItemInput("飲料", "0", 0)).toEqual({
      ok: true,
      name: "飲料",
      price: 0,
    });
    expect(validateBillItemInput("飲料", "180", 0)).toEqual({
      ok: true,
      name: "飲料",
      price: 180,
    });
  });

  it("名單驗證擋下空白、超過 12 字與同名", () => {
    const members = [{ id: "m-1", name: "阿志" }];
    expect(validateBillMemberInput("", members).ok).toBe(false);
    expect(validateBillMemberInput("超過十二個字的名字真的不行啦", members).ok).toBe(false);
    expect(validateBillMemberInput("阿志", members)).toEqual({
      ok: false,
      message: "換一個名字",
    });
    expect(validateBillMemberInput(" 小安 ", members)).toEqual({
      ok: true,
      name: "小安",
    });
  });

  it("新增與移除成員會同步更新品項權重與付款人", () => {
    let draft = createDefaultBillDraft();
    draft = addBillMemberDraft(draft, "m-1", "阿志");
    draft = addBillMemberDraft(draft, "m-2", "小安");
    draft = {
      ...draft,
      items: [createBillItemDraft("i-1", "炒飯", 280, draft.members)],
    };
    draft = addBillMemberDraft(draft, "m-3", "小華");
    expect(draft.items[0].weights).toEqual({ "m-1": 1, "m-2": 1, "m-3": 1 });

    draft = removeBillMemberDraft(draft, "m-1");
    expect(draft.payerId).toBe("m-2");
    expect(draft.items[0].weights).toEqual({ "m-2": 1, "m-3": 1 });
  });

  it("平分與按比例切換保留勾選，並正確計算 180 元 4:1:1 與 100 元差額", () => {
    let draft = createDefaultBillDraft();
    draft = addBillMemberDraft(draft, "m-1", "A");
    draft = addBillMemberDraft(draft, "m-2", "B");
    draft = addBillMemberDraft(draft, "m-3", "C");

    let item = createBillItemDraft("i-1", "飲料", 180, draft.members);
    item = toggleBillItemMode(item);
    expect(item.splitMode).toBe("ratio");
    expect(item.weights).toEqual({ "m-1": 1, "m-2": 1, "m-3": 1 });

    item = setBillItemRatioWeight(item, "m-1", 4);
    expect(calculateBillDraftItemShares(item, draft.members, "m-1")).toEqual({
      "m-1": 120,
      "m-2": 30,
      "m-3": 30,
    });

    item = toggleBillItemEqualMember(item, "m-3");
    item = toggleBillItemMode(item);
    expect(item.splitMode).toBe("equal");
    expect(item.weights).toEqual({ "m-1": 1, "m-2": 1, "m-3": 0 });

    const allZero = {
      ...item,
      weights: { "m-1": 0, "m-2": 0, "m-3": 0 },
    };
    expect(calculateBillDraftItemShares(allZero, draft.members, "m-1")).toBeNull();
    const zeroErrors = validateBillDraft({ ...draft, name: "聚餐", items: [allZero] });
    expect(zeroErrors?.split?.["i-1"]).toBe("至少要有一個人");
  });

  it("付款資訊要求兩欄一起填寫或一起空白並符合格式", () => {
    expect(validatePaymentFields(true, "", "")).toEqual({
      ok: true,
      payment: null,
    });
    expect(validatePaymentFields(true, "822", "").ok).toBe(false);
    expect(validatePaymentFields(true, "12", "0123456789").ok).toBe(false);
    expect(validatePaymentFields(true, "822", "123").ok).toBe(false);
    expect(validatePaymentFields(true, "822", "012345678901234567890").ok).toBe(false);
    expect(validatePaymentFields(true, "822", "0123456789")).toEqual({
      ok: true,
      payment: { bankCode: "822", account: "0123456789" },
    });
  });

  it("套用收據保留總額比對資訊，且產生的 payload 通過後端 schema 驗證", () => {
    let draft = createDefaultBillDraft();
    draft.name = "週五聚餐";
    draft = addBillMemberDraft(draft, "m-1", "阿志");
    draft = addBillMemberDraft(draft, "m-2", "小安");
    draft = addBillMemberDraft(draft, "m-3", "小華");

    const parsed = parseReceiptInput('{"items":[{"name":"炒飯","price":280}],"total":300}');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.totalMismatch).toBe(true);

    let seq = 1;
    const applied = applyReceiptItemsToDraft(
      draft,
      parsed.items,
      parsed.receiptTotal,
      "replace",
      () => `i-${seq++}`,
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.draft.receiptTotal).toBe(300);

    const ready: typeof draft = {
      ...applied.draft,
      payerId: "m-2",
      serviceFeeEnabled: true,
      serviceFeeText: "10",
      paymentEnabled: true,
      bankCode: "812",
      account: "1234567890",
      signalEnabled: true,
      questions: [
        {
          id: "bq-1",
          templateId: null,
          templateDefaultPct: null,
          text: "該散了嗎",
          thresholdMode: "pct",
          thresholdPct: 60,
          requiredVotes: 2,
        },
      ],
    };

    expect(validateBillDraft(ready)).toBeNull();
    const payload = buildCreateBillRoomPayload(ready);
    expect(payload.payerIndex).toBe(1);
    const checked = createBillRoomSchema.safeParse(payload);
    expect(checked.success).toBe(true);
  });

  it("步驟前進與返回維持堆疊一致，跨步驟跳回使用 replace 避免退錯頁", () => {
    const stack = resolveBillNavigation(["type", "bill-items"], "bill-items", "bill-members", "forward");
    expect(stack).toEqual({
      method: "push",
      nextStack: ["type", "bill-items", "bill-members"],
    });

    const backToItems = resolveBillNavigation(stack.nextStack, "bill-members", "bill-items", "back");
    expect(backToItems).toEqual({
      method: "back",
      nextStack: ["type", "bill-items"],
    });

    const toMembers = resolveBillNavigation(backToItems.nextStack, "bill-items", "bill-members", "forward");
    const toSplit = resolveBillNavigation(toMembers.nextStack, "bill-members", "bill-split", "forward");
    expect(resolveBillNavigation(toSplit.nextStack, "bill-split", "bill-members", "back")).toEqual({
      method: "back",
      nextStack: ["type", "bill-items", "bill-members"],
    });

    const toOptions = resolveBillNavigation(toSplit.nextStack, "bill-split", "bill-options", "forward");
    expect(resolveBillNavigation(toOptions.nextStack, "bill-options", "bill-split", "back")).toEqual({
      method: "back",
      nextStack: ["type", "bill-items", "bill-members", "bill-split"],
    });

    // 從分帳或額外選項直接跳回品項，不可只退一格
    expect(resolveBillNavigation(toSplit.nextStack, "bill-split", "bill-items", "back")).toEqual({
      method: "replace",
      nextStack: ["bill-items"],
    });
    expect(resolveBillNavigation(toOptions.nextStack, "bill-options", "bill-members", "back")).toEqual({
      method: "replace",
      nextStack: ["bill-members"],
    });

    // popstate 同步：停在同一頁不重複 pop，退到更前面會裁切堆疊，退回 type 清空
    expect(syncBillStepStackOnPopState(toSplit.nextStack, "bill-split")).toEqual(toSplit.nextStack);
    expect(syncBillStepStackOnPopState(toSplit.nextStack, "bill-items")).toEqual(["type", "bill-items"]);
    expect(syncBillStepStackOnPopState(toSplit.nextStack, "type")).toEqual([]);
    expect(syncBillStepStackOnPopState([], "bill-members")).toEqual(["bill-members"]);
  });

  it("還原草稿後可推導不重複的下一個 ID 序號並保留所有欄位", () => {
    expect(getNextDraftSeq([{ id: "bi-1" }, { id: "bi-4" }], "bi-", 1)).toBe(5);
    expect(getNextDraftSeq([], "bm-", 1)).toBe(1);
    expect(getNextDraftSeq([{ id: "bq-1" }], "bq-", 2)).toBe(2);

    let draft = createDefaultBillDraft();
    draft.name = "聚餐";
    draft = addBillMemberDraft(draft, "bm-1", "阿志");
    draft = addBillMemberDraft(draft, "bm-2", "小安");
    draft = {
      ...draft,
      items: [createBillItemDraft("bi-1", "拉麵", 250, draft.members)],
      serviceFeeEnabled: true,
      serviceFeeText: "10",
      paymentEnabled: true,
      bankCode: "822",
      account: "0123456789",
      receiptTotal: 250,
    };

    expect(parseBillDraft(draft)).toEqual(draft);
    expect(parseBillDraft({ ...draft, payerId: "missing" })?.payerId).toBe("bm-1");
    expect(parseBillDraft({ name: 123 })).toBeNull();
    expect(parseBillDraft(null)).toBeNull();
  });

  it("差額處理三種方式與逐人自訂都會正確計算並寫進建房內容", () => {
    let draft = createDefaultBillDraft();
    draft.name = "火鍋";
    draft = addBillMemberDraft(draft, "m-1", "甲");
    draft = addBillMemberDraft(draft, "m-2", "乙");
    draft = addBillMemberDraft(draft, "m-3", "丙");
    draft = {
      ...draft,
      payerId: "m-1",
      items: [createBillItemDraft("i-1", "湯底", 100, draft.members)],
    };

    // 付款人吸收（預設）
    const s0 = calculateBillDraftSummary(draft);
    expect(draft.roundUpMode).toBe("payer");
    expect(s0?.roundUpEligibleMemberIds).toEqual(["m-2", "m-3"]);
    expect(s0?.shortfall).toBe(0.67);
    expect(s0?.memberTotals).toEqual({ "m-1": 34, "m-2": 33, "m-3": 33 });

    // 補到沒有缺額：只有名單前面的乙多付
    const fill = setBillRoundUpMode(draft, "fill");
    const sFill = calculateBillDraftSummary(fill);
    expect(sFill?.memberTotals).toEqual({ "m-1": 33, "m-2": 34, "m-3": 33 });
    expect(resolveBillRoundUpMemberIds(fill, sFill!)).toEqual(["m-2"]);
    expect(buildCreateBillRoomPayload(fill).members).toEqual([
      { name: "甲" },
      { name: "乙", roundUp: true },
      { name: "丙" },
    ]);

    // 被捨去的人都多付：乙丙都多付，付款人少付
    const all = setBillRoundUpMode(draft, "all");
    expect(calculateBillDraftSummary(all)?.memberTotals).toEqual({
      "m-1": 32,
      "m-2": 34,
      "m-3": 34,
    });

    // 逐人自訂：從「補到沒有缺額」的結果改成只讓丙多付，方式變成自訂
    const custom = toggleBillMemberRoundUp(fill, "m-3", ["m-2"]);
    expect(custom.roundUpMode).toBe("custom");
    expect(custom.roundUpMemberIds).toEqual(["m-2", "m-3"]);
    const customOnlyC = toggleBillMemberRoundUp(custom, "m-2", ["m-2", "m-3"]);
    expect(calculateBillDraftSummary(customOnlyC)?.memberTotals).toEqual({
      "m-1": 33,
      "m-2": 33,
      "m-3": 34,
    });

    // 付款人不能切換
    expect(toggleBillMemberRoundUp(draft, "m-1", []).roundUpMode).toBe("payer");

    // 草稿還原保留方式，過濾付款人與不存在的成員
    expect(parseBillDraft(fill)?.roundUpMode).toBe("fill");
    const restored = parseBillDraft({
      ...customOnlyC,
      roundUpMemberIds: ["m-1", "m-3", "m-3", "ghost"],
    });
    expect(restored?.roundUpMode).toBe("custom");
    expect(restored?.roundUpMemberIds).toEqual(["m-3"]);
    // 舊草稿只有名單沒有方式，視為自訂
    const legacy: Record<string, unknown> = { ...customOnlyC };
    delete legacy.roundUpMode;
    expect(parseBillDraft(legacy)?.roundUpMode).toBe("custom");

    const payload = buildCreateBillRoomPayload(customOnlyC);
    expect(payload.members).toEqual([
      { name: "甲" },
      { name: "乙" },
      { name: "丙", roundUp: true },
    ]);
    expect(createBillRoomSchema.safeParse(payload).success).toBe(true);

    // 移除丙後，逐人指定的名單也跟著清除
    expect(removeBillMemberDraft(customOnlyC, "m-3").roundUpMemberIds).toEqual([]);
  });
});
