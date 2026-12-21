"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
} from "react";
import { BackButton } from "@/components/back-button";
import { Banner } from "@/components/banner";
import { formatAmount } from "@/components/bill-view";
import {
  createBillRoom,
  fetchTemplates,
  type PublicRoomDto,
  type QuestionTemplateDto,
} from "@/components/client/api";
import {
  addBillMemberDraft,
  applyReceiptItemsToDraft,
  buildCreateBillRoomPayload,
  calculateBillDraftItemShares,
  calculateBillDraftSummary,
  createBillItemDraft,
  createDefaultBillDraft,
  getNextDraftSeq,
  RECEIPT_PROMPT,
  removeBillMemberDraft,
  resolveBillRoundUpMemberIds,
  setBillItemRatioWeight,
  setBillRoundUpMode,
  sumBillItems,
  toggleBillItemEqualMember,
  toggleBillItemMode,
  toggleBillMemberRoundUp,
  validateBillDraft,
  validateBillItemInput,
  validateBillMemberInput,
  type BillDraft,
  type BillFieldErrors,
  type BillRoundUpMode,
} from "@/components/client/bill-form";
import { createDraftQuestion, type SignalFieldErrors } from "@/components/client/signal-form";
import {
  clearBillDraft,
  readBillDraft,
  saveBillDraft,
} from "@/components/client/storage";
import { Collapsible } from "@/components/collapsible";
import { Copyable } from "@/components/copyable";
import { EmptyState } from "@/components/empty-state";
import { CheckIcon, CloseIcon, EqualIcon, RatioIcon } from "@/components/icons";
import { QuestionDraftList } from "@/components/question-draft-list";
import { Stepper } from "@/components/stepper";
import { Tooltip } from "@/components/tooltip";
import { parseReceiptInput, type ParseReceiptResult } from "@/lib/bill/receipt";
import {
  MAX_ROOM_QUESTIONS,
  MEMBER_NAME_MAX_LENGTH,
  MIN_BILL_MEMBERS,
  MIN_QUESTION_MEMBERS,
  ROOM_NAME_MAX_LENGTH,
} from "@/lib/validation/room";

export type BillStep =
  | "bill-items"
  | "bill-members"
  | "bill-split"
  | "bill-options";

const BILL_STEPS: readonly BillStep[] = [
  "bill-items",
  "bill-members",
  "bill-split",
  "bill-options",
];

interface BillRoomFlowProps {
  step: BillStep;
  onNavigateStep: (next: BillStep | "type", mode: "forward" | "back") => void;
  onCreated: (room: PublicRoomDto, ownerKey: string) => void;
}

const SERVER_BILL_DRAFT: BillDraft = createDefaultBillDraft();
let billDraftLoaded = false;
let billDraftCache: BillDraft = SERVER_BILL_DRAFT;
const billDraftListeners = new Set<() => void>();

function ensureBillDraftLoaded(): BillDraft {
  if (!billDraftLoaded) {
    billDraftLoaded = true;
    billDraftCache = readBillDraft() ?? createDefaultBillDraft();
  }
  return billDraftCache;
}

function subscribeBillDraft(listener: () => void): () => void {
  billDraftListeners.add(listener);
  return () => {
    billDraftListeners.delete(listener);
  };
}

function getBillDraftSnapshot(): BillDraft {
  return ensureBillDraftLoaded();
}

function getServerBillDraftSnapshot(): BillDraft {
  return SERVER_BILL_DRAFT;
}

function setDraft(
  nextOrUpdater: BillDraft | ((prev: BillDraft) => BillDraft),
): void {
  const prev = ensureBillDraftLoaded();
  const next =
    typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
  if (next === prev) {
    return;
  }
  billDraftCache = next;
  saveBillDraft(next);
  for (const listener of billDraftListeners) {
    listener();
  }
}

function resetBillDraftStore(): void {
  billDraftLoaded = true;
  billDraftCache = createDefaultBillDraft();
  clearBillDraft();
  for (const listener of billDraftListeners) {
    listener();
  }
}

export function BillRoomFlow({
  step,
  onNavigateStep,
  onCreated,
}: BillRoomFlowProps) {
  const draft = useSyncExternalStore(
    subscribeBillDraft,
    getBillDraftSnapshot,
    getServerBillDraftSnapshot,
  );
  const [fieldErrors, setFieldErrors] = useState<BillFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Step 1: 品項與 AI 讀收據
  const [itemNameInput, setItemNameInput] = useState("");
  const [itemPriceInput, setItemPriceInput] = useState("");
  const [itemInputError, setItemInputError] = useState<string | null>(null);
  const [itemComposing, setItemComposing] = useState(false);
  const itemNameRef = useRef<HTMLInputElement>(null);

  const [receiptOpen, setReceiptOpen] = useState(false);
  const [receiptText, setReceiptText] = useState("");
  const [receiptPreview, setReceiptPreview] = useState<Extract<
    ParseReceiptResult,
    { ok: true }
  > | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const receiptTextareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Step 2: 名單
  const [memberInput, setMemberInput] = useState("");
  const [memberInputError, setMemberInputError] = useState<string | null>(null);
  const [memberComposing, setMemberComposing] = useState(false);

  // Step 3: 分帳展開狀態
  const [openItemIds, setOpenItemIds] = useState<Record<string, boolean>>({});

  // Step 4: 匿名投票模板與門檻展開狀態
  const [templates, setTemplates] = useState<QuestionTemplateDto[]>([]);
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [openThresholdIds, setOpenThresholdIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (step !== "bill-options" || !draft.signalEnabled || templatesLoaded) {
      return;
    }
    let active = true;
    void fetchTemplates().then((res) => {
      if (!active) {
        return;
      }
      if (res.ok && Array.isArray(res.data?.templates)) {
        setTemplates(res.data.templates);
      }
      setTemplatesLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [draft.signalEnabled, step, templatesLoaded]);

  const stepIndex = BILL_STEPS.indexOf(step);
  const itemsTotal = sumBillItems(draft.items);
  const hasReceiptMismatch =
    draft.items.length > 0 &&
    draft.receiptTotal !== null &&
    itemsTotal !== draft.receiptTotal;

  const resetAllDraft = () => {
    resetBillDraftStore();
    setFieldErrors({});
    setSubmitError(null);
    setItemNameInput("");
    setItemPriceInput("");
    setItemInputError(null);
    setReceiptOpen(false);
    setReceiptText("");
    setReceiptPreview(null);
    setReceiptError(null);
    setMemberInput("");
    setMemberInputError(null);
    setOpenItemIds({});
    setOpenThresholdIds({});
  };

  const handleBack = () => {
    if (stepIndex <= 0) {
      onNavigateStep("type", "back");
      return;
    }
    onNavigateStep(BILL_STEPS[stepIndex - 1], "back");
  };

  const handleAddItem = () => {
    const check = validateBillItemInput(
      itemNameInput,
      itemPriceInput,
      draft.items.length,
    );
    if (!check.ok) {
      setItemInputError(check.message);
      return;
    }

    const currentDraft = ensureBillDraftLoaded();
    const id = `bi-${getNextDraftSeq(currentDraft.items, "bi-", 1)}`;
    const created = createBillItemDraft(
      id,
      check.name,
      check.price,
      currentDraft.members,
    );
    setDraft((prev) => ({ ...prev, items: [...prev.items, created] }));
    setItemNameInput("");
    setItemPriceInput("");
    setItemInputError(null);
    setFieldErrors((prev) => ({ ...prev, items: undefined }));
    itemNameRef.current?.focus();
  };

  const handleRemoveItem = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      items: prev.items.filter((item) => item.id !== id),
    }));
    setOpenItemIds((prev) => {
      if (!(id in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setFieldErrors((prev) => {
      if (!prev.split?.[id]) {
        return prev;
      }
      const nextSplit = { ...prev.split };
      delete nextSplit[id];
      return {
        ...prev,
        split: Object.keys(nextSplit).length > 0 ? nextSplit : undefined,
      };
    });
  };

  const parseReceipt = (raw: string, format?: "json" | "csv") => {
    const res = parseReceiptInput(raw, format);
    if (!res.ok) {
      setReceiptPreview(null);
      setReceiptError(res.message);
      return;
    }
    setReceiptError(null);
    setReceiptPreview(res);
  };

  const handleReceiptFileChange = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    const text = await file.text();
    setReceiptText(text);
    const lowerName = file.name.toLowerCase();
    const format = lowerName.endsWith(".json")
      ? "json"
      : lowerName.endsWith(".csv")
        ? "csv"
        : undefined;
    parseReceipt(text, format);
  };

  const handleApplyReceipt = (mode: "replace" | "append") => {
    if (!receiptPreview) {
      return;
    }
    const currentDraft = ensureBillDraftLoaded();
    let nextSeq = getNextDraftSeq(currentDraft.items, "bi-", 1);
    const res = applyReceiptItemsToDraft(
      currentDraft,
      receiptPreview.items,
      receiptPreview.receiptTotal,
      mode,
      () => `bi-${nextSeq++}`,
    );
    if (!res.ok) {
      setReceiptError(res.message);
      return;
    }
    setDraft(res.draft);
    setReceiptText("");
    setReceiptPreview(null);
    setReceiptError(null);
    setReceiptOpen(false);
    setItemInputError(null);
  };

  const handleAddMember = () => {
    const check = validateBillMemberInput(memberInput, draft.members);
    if (!check.ok) {
      setMemberInputError(check.message);
      return;
    }
    const currentDraft = ensureBillDraftLoaded();
    const id = `bm-${getNextDraftSeq(currentDraft.members, "bm-", 1)}`;
    setDraft((prev) => addBillMemberDraft(prev, id, check.name));
    setMemberInput("");
    setMemberInputError(null);
    setFieldErrors((prev) => ({
      ...prev,
      members: undefined,
      payer: undefined,
      signal: undefined,
    }));
  };

  const handleRemoveMember = (id: string) => {
    setDraft((prev) => removeBillMemberDraft(prev, id));
    setFieldErrors((prev) => ({ ...prev, members: undefined, payer: undefined }));
  };

  const clearSplitError = (itemId: string) => {
    setFieldErrors((prev) => {
      if (!prev.split?.[itemId]) {
        return prev;
      }
      const nextSplit = { ...prev.split };
      delete nextSplit[itemId];
      return {
        ...prev,
        split: Object.keys(nextSplit).length > 0 ? nextSplit : undefined,
      };
    });
  };

  const handleNextFromItems = () => {
    if (draft.name.trim().length === 0) {
      setFieldErrors((prev) => ({ ...prev, name: "填房間名稱" }));
      return;
    }
    if (draft.name.trim().length > ROOM_NAME_MAX_LENGTH) {
      setFieldErrors((prev) => ({
        ...prev,
        name: `最多 ${ROOM_NAME_MAX_LENGTH} 字`,
      }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, name: undefined }));
    onNavigateStep("bill-members", "forward");
  };

  const handleNextFromMembers = () => {
    if (draft.members.length < MIN_BILL_MEMBERS) {
      setFieldErrors((prev) => ({
        ...prev,
        members: `至少 ${MIN_BILL_MEMBERS} 人`,
      }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, members: undefined }));
    onNavigateStep("bill-split", "forward");
  };

  const handleNextFromSplit = () => {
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
      setFieldErrors((prev) => ({ ...prev, split: splitErrors }));
      setOpenItemIds((prev) => {
        const next = { ...prev };
        for (const id of Object.keys(splitErrors)) {
          next[id] = true;
        }
        return next;
      });
      return;
    }
    setFieldErrors((prev) => ({ ...prev, split: undefined }));
    onNavigateStep("bill-options", "forward");
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const errors = validateBillDraft(draft);
    if (errors) {
      setFieldErrors(errors);
      setSubmitError(null);
      if (errors.serviceFee && !draft.serviceFeeEnabled) {
        setDraft((prev) => ({ ...prev, serviceFeeEnabled: true }));
      }
      if (errors.payment && !draft.paymentEnabled) {
        setDraft((prev) => ({ ...prev, paymentEnabled: true }));
      }
      if (errors.signal && "questions" in errors.signal) {
        const thresholdIds = Object.entries(errors.signal.questions)
          .filter(([, err]) => Boolean(err.threshold))
          .map(([id]) => id);
        if (thresholdIds.length > 0) {
          setOpenThresholdIds((prev) => {
            const next = { ...prev };
            for (const id of thresholdIds) {
              next[id] = true;
            }
            return next;
          });
        }
      }
      return;
    }

    setFieldErrors({});
    setSubmitError(null);
    setSubmitting(true);

    const res = await createBillRoom(buildCreateBillRoomPayload(draft));
    setSubmitting(false);

    if (!res.ok) {
      setSubmitError(res.message);
      return;
    }

    const { room, ownerKey } = res.data;
    resetAllDraft();
    onCreated(room, ownerKey);
  };

  const signalErrors: SignalFieldErrors | null =
    fieldErrors.signal && "questions" in fieldErrors.signal
      ? fieldErrors.signal
      : null;

  const previousStepIssue =
    fieldErrors.name
      ? { target: "bill-items" as BillStep, label: fieldErrors.name, action: "回品項" }
      : fieldErrors.items
        ? { target: "bill-items" as BillStep, label: fieldErrors.items, action: "回品項" }
        : fieldErrors.members
          ? { target: "bill-members" as BillStep, label: fieldErrors.members, action: "回名單" }
          : fieldErrors.payer
            ? { target: "bill-members" as BillStep, label: fieldErrors.payer, action: "回名單" }
            : fieldErrors.split
              ? { target: "bill-split" as BillStep, label: "有品項沒人分擔", action: "回分帳" }
              : null;

  const header = (
    <div className="mb-2 flex items-center justify-between">
      <BackButton onClick={handleBack} />
      <div className="flex items-center gap-1.5" aria-hidden="true">
        {BILL_STEPS.map((s, index) => (
          <span
            key={s}
            className={`h-1.5 rounded-full transition-all duration-200 ${
              index === stepIndex
                ? "w-4 bg-[var(--text)]"
                : index < stepIndex
                  ? "w-1.5 bg-[var(--muted)]"
                  : "w-1.5 bg-[var(--control)]"
            }`}
          />
        ))}
      </div>
    </div>
  );

  if (step === "bill-items") {
    return (
      <div key="bill-items" className="flex flex-1 flex-col page-enter">
        {header}

        {hasReceiptMismatch ? (
          <Banner tone="warning" className="stagger-item mb-4">
            品項加總 {formatAmount(itemsTotal)}，收據{" "}
            {formatAmount(draft.receiptTotal ?? 0)}
          </Banner>
        ) : null}

        <h1
          className="stagger-item mb-5 text-[28px] font-bold leading-[1.2] tracking-[-0.015em]"
          style={{ ["--i" as string]: 0 }}
        >
          品項
        </h1>

        <div className="stagger-item space-y-5 pb-24" style={{ ["--i" as string]: 1 }}>
          <div>
            <label
              htmlFor="bill-room-name"
              className="mb-1.5 block text-[13px] text-[var(--faint)]"
            >
              房間名稱
            </label>
            <input
              id="bill-room-name"
              type="text"
              value={draft.name}
              maxLength={ROOM_NAME_MAX_LENGTH}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, name: event.target.value }));
                if (fieldErrors.name) {
                  setFieldErrors((prev) => ({ ...prev, name: undefined }));
                }
              }}
              placeholder="週五聚餐"
              aria-invalid={fieldErrors.name ? true : undefined}
              className="w-full border-0 border-b border-[var(--line-bright)] bg-transparent px-0 py-2 text-[20px] font-semibold text-[var(--text)] outline-none transition-colors placeholder:font-normal placeholder:text-[var(--faint)] focus:border-[var(--accent)]"
            />
            {fieldErrors.name ? (
              <p className="mt-1.5 text-[13px] text-[var(--bad)]" role="alert">
                {fieldErrors.name}
              </p>
            ) : null}
          </div>

          <div>
            <div className="grid grid-cols-[1fr_104px_auto] items-center gap-2">
              <input
                ref={itemNameRef}
                type="text"
                value={itemNameInput}
                onChange={(event) => {
                  setItemNameInput(event.target.value);
                  if (itemInputError) {
                    setItemInputError(null);
                  }
                }}
                onCompositionStart={() => setItemComposing(true)}
                onCompositionEnd={() => setItemComposing(false)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !itemComposing) {
                    event.preventDefault();
                    handleAddItem();
                  }
                }}
                placeholder="品項"
                aria-label="品項名稱"
                className="input-field h-11 min-w-0 px-3"
              />
              <input
                type="text"
                inputMode="numeric"
                value={itemPriceInput}
                onChange={(event) => {
                  setItemPriceInput(event.target.value);
                  if (itemInputError) {
                    setItemInputError(null);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleAddItem();
                  }
                }}
                placeholder="價格"
                aria-label="品項價格"
                className="input-field h-11 min-w-0 px-2.5 text-right"
              />
              <button
                type="button"
                onClick={handleAddItem}
                className="btn-base h-11 shrink-0 px-3.5 text-[14px]"
              >
                新增
              </button>
            </div>
            {itemInputError ? (
              <p className="mt-1.5 text-[13px] text-[var(--bad)]" role="alert">
                {itemInputError}
              </p>
            ) : null}
          </div>

          {draft.items.length === 0 ? (
            <EmptyState title="沒有品項" />
          ) : (
            <div className="divide-y divide-[var(--line)] border-t border-b border-[var(--line)]">
              {draft.items.map((item) => (
                <div
                  key={item.id}
                  className="flex min-h-[50px] items-center justify-between gap-3 py-2"
                >
                  <span className="min-w-0 flex-1 text-[15px] text-[var(--text)] wrap-anywhere">
                    {item.name}
                  </span>
                  <span className="shrink-0 text-[15px] text-[var(--muted)]">
                    {formatAmount(item.price)}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveItem(item.id)}
                    aria-label={`移除 ${item.name}`}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--faint)] transition-colors hover:bg-[var(--control)] hover:text-[var(--text)]"
                  >
                    <CloseIcon className="h-4 w-4" />
                  </button>
                </div>
              ))}
              <div className="flex min-h-[46px] items-center justify-between py-2 text-[14px]">
                <span className="text-[var(--faint)]">小計</span>
                <span className="font-semibold text-[var(--text)]">
                  {formatAmount(itemsTotal)}
                </span>
              </div>
            </div>
          )}

          <Collapsible
            label="AI 讀收據"
            variant="chevron"
            open={receiptOpen}
            onOpenChange={setReceiptOpen}
            className="border-t border-[var(--line)] pt-1"
          >
            <div className="space-y-3 pt-1">
              <Copyable
                value={RECEIPT_PROMPT}
                label="Prompt"
                ariaLabel="複製 AI 讀收據 prompt"
              />

              <textarea
                ref={receiptTextareaRef}
                value={receiptText}
                onChange={(event) => {
                  setReceiptText(event.target.value);
                  if (receiptError) {
                    setReceiptError(null);
                  }
                }}
                onPaste={() => {
                  window.setTimeout(() => {
                    const value = receiptTextareaRef.current?.value ?? "";
                    if (value.trim().length > 0) {
                      parseReceipt(value);
                    }
                  }, 0);
                }}
                rows={4}
                placeholder="貼上 JSON 或 CSV"
                aria-label="收據內容"
                className="w-full resize-y rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5 text-[14px] text-[var(--text)] outline-none transition-colors placeholder:text-[var(--faint)] focus:border-[var(--accent)]"
              />

              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.csv,application/json,text/csv,text/plain"
                onChange={(event) => void handleReceiptFileChange(event)}
                className="sr-only"
                aria-label="選擇收據檔案"
              />

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="btn-base btn-sm flex-1"
                >
                  選檔案
                </button>
                <button
                  type="button"
                  onClick={() => parseReceipt(receiptText)}
                  className="btn-base btn-sm flex-1"
                >
                  預覽
                </button>
              </div>

              {receiptError ? (
                <Banner tone="error">{receiptError}</Banner>
              ) : null}

              {receiptPreview ? (
                <div className="rounded-[var(--r-card)] border border-[var(--line)] bg-[var(--surface)] p-4">
                  {receiptPreview.totalMismatch ? (
                    <Banner tone="warning" className="mb-3">
                      品項加總 {formatAmount(receiptPreview.itemsTotal)}，收據{" "}
                      {formatAmount(receiptPreview.receiptTotal ?? 0)}
                    </Banner>
                  ) : null}

                  <div className="max-h-[180px] divide-y divide-[var(--line)] overflow-y-auto">
                    {receiptPreview.items.map((item, idx) => (
                      <div
                        key={`${item.name}-${idx}`}
                        className="flex items-center justify-between gap-3 py-2 text-[14px]"
                      >
                        <span className="min-w-0 flex-1 text-[var(--text)] wrap-anywhere">
                          {item.name}
                        </span>
                        <span className="shrink-0 text-[var(--muted)]">
                          {formatAmount(item.price)}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="mt-2 flex items-center justify-between border-t border-[var(--line)] pt-2.5 text-[14px] font-semibold">
                    <span>加總</span>
                    <span>{formatAmount(receiptPreview.itemsTotal)}</span>
                  </div>

                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setReceiptPreview(null);
                        setReceiptError(null);
                      }}
                      className="btn-base btn-sm flex-1"
                    >
                      取消
                    </button>
                    {draft.items.length > 0 ? (
                      <>
                        <button
                          type="button"
                          onClick={() => handleApplyReceipt("append")}
                          className="btn-base btn-sm flex-1"
                        >
                          加入
                        </button>
                        <button
                          type="button"
                          onClick={() => handleApplyReceipt("replace")}
                          className="btn-base btn-primary btn-sm flex-1"
                        >
                          取代
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleApplyReceipt("replace")}
                        className="btn-base btn-primary btn-sm flex-1"
                      >
                        套用
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </Collapsible>
        </div>

        <div className="flex-1" />

        <div className="sticky bottom-0 -mx-5 border-t border-[var(--line)]/70 bg-[var(--bg)]/90 px-5 pt-3 pb-[max(16px,env(safe-area-inset-bottom))] backdrop-blur-md">
          <button
            type="button"
            onClick={handleNextFromItems}
            className="btn-base btn-primary w-full"
          >
            下一步
          </button>
        </div>
      </div>
    );
  }

  if (step === "bill-members") {
    return (
      <div key="bill-members" className="flex flex-1 flex-col page-enter">
        {header}

        <h1
          className="stagger-item mb-5 text-[28px] font-bold leading-[1.2] tracking-[-0.015em]"
          style={{ ["--i" as string]: 0 }}
        >
          名單
        </h1>

        <div className="stagger-item pb-24" style={{ ["--i" as string]: 1 }}>
          <div className="divide-y divide-[var(--line)] border-t border-b border-[var(--line)]">
            {draft.members.map((member) => {
              const isPayer = draft.payerId === member.id;
              return (
                <div
                  key={member.id}
                  className="flex min-h-[52px] items-center justify-between gap-2"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={isPayer}
                    onClick={() => {
                      setDraft((prev) => ({
                        ...prev,
                        payerId: member.id,
                        roundUpMemberIds: prev.roundUpMemberIds.filter(
                          (id) => id !== member.id,
                        ),
                      }));
                      setFieldErrors((prev) => ({ ...prev, payer: undefined }));
                    }}
                    className="flex min-h-[52px] min-w-0 flex-1 items-center gap-3 text-left"
                  >
                    <span
                      aria-hidden="true"
                      className={`h-[18px] w-[18px] shrink-0 rounded-full border transition-all duration-150 ${
                        isPayer
                          ? "border-[var(--text)] bg-[var(--text)] shadow-[inset_0_0_0_4px_var(--bg)]"
                          : "border-[var(--faint)]"
                      }`}
                    />
                    <span
                      className={`min-w-0 truncate text-[15px] ${
                        isPayer
                          ? "font-semibold text-[var(--text)]"
                          : "text-[var(--text)]"
                      }`}
                    >
                      {member.name}
                    </span>
                    {isPayer ? (
                      <span className="shrink-0 text-[12px] text-[var(--faint)]">
                        我
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemoveMember(member.id)}
                    aria-label={`移除 ${member.name}`}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--faint)] transition-colors hover:bg-[var(--control)] hover:text-[var(--text)]"
                  >
                    <CloseIcon className="h-4 w-4" />
                  </button>
                </div>
              );
            })}

            <div className="flex min-h-[52px] items-center gap-2">
              <input
                type="text"
                value={memberInput}
                maxLength={MEMBER_NAME_MAX_LENGTH + 4}
                onChange={(event) => {
                  setMemberInput(event.target.value);
                  if (memberInputError) {
                    setMemberInputError(null);
                  }
                }}
                onCompositionStart={() => setMemberComposing(true)}
                onCompositionEnd={() => setMemberComposing(false)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !memberComposing) {
                    event.preventDefault();
                    handleAddMember();
                  }
                }}
                placeholder="名字"
                aria-label="新增名字"
                className="h-[52px] min-w-0 flex-1 bg-transparent px-0 text-[15px] text-[var(--text)] outline-none placeholder:text-[var(--faint)]"
              />
              <button
                type="button"
                onClick={handleAddMember}
                className="shrink-0 rounded-[8px] px-2.5 py-1.5 text-[14px] font-medium text-[var(--muted)] transition-colors hover:bg-[var(--control)] hover:text-[var(--text)]"
              >
                新增
              </button>
            </div>
          </div>

          {memberInputError ? (
            <p className="mt-2 text-[13px] text-[var(--bad)]" role="alert">
              {memberInputError}
            </p>
          ) : null}
          {fieldErrors.members ? (
            <p className="mt-2 text-[13px] text-[var(--bad)]" role="alert">
              {fieldErrors.members}
            </p>
          ) : null}
        </div>

        <div className="flex-1" />

        <div className="sticky bottom-0 -mx-5 border-t border-[var(--line)]/70 bg-[var(--bg)]/90 px-5 pt-3 pb-[max(16px,env(safe-area-inset-bottom))] backdrop-blur-md">
          <button
            type="button"
            onClick={handleNextFromMembers}
            className="btn-base btn-primary w-full"
          >
            下一步
          </button>
        </div>
      </div>
    );
  }

  if (step === "bill-split") {
    return (
      <div key="bill-split" className="flex flex-1 flex-col page-enter">
        {header}

        <h1
          className="stagger-item mb-5 text-[28px] font-bold leading-[1.2] tracking-[-0.015em]"
          style={{ ["--i" as string]: 0 }}
        >
          分帳
        </h1>

        <div className="stagger-item pb-24" style={{ ["--i" as string]: 1 }}>
          {draft.items.length === 0 ? (
            <EmptyState
              title="沒有品項"
              action={
                <button
                  type="button"
                  onClick={() => onNavigateStep("bill-items", "back")}
                  className="btn-base"
                >
                  回品項
                </button>
              }
            />
          ) : (
            <div className="divide-y divide-[var(--line)] border-t border-b border-[var(--line)]">
              {draft.items.map((item) => {
                const isRatio = item.splitMode === "ratio";
                const itemShares = calculateBillDraftItemShares(
                  item,
                  draft.members,
                  draft.payerId,
                );
                const splitError = fieldErrors.split?.[item.id];
                const isAllZero = itemShares === null && draft.members.length > 0;

                return (
                  <div key={item.id} className="py-1">
                    <Collapsible
                      label={item.name}
                      summary={formatAmount(item.price)}
                      open={Boolean(openItemIds[item.id])}
                      onOpenChange={(nextOpen) =>
                        setOpenItemIds((prev) => ({
                          ...prev,
                          [item.id]: nextOpen,
                        }))
                      }
                    >
                      <div className="pb-2">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="text-[13px] text-[var(--bad)]" role="alert">
                            {splitError ?? (isAllZero ? "至少要有一個人" : "")}
                          </span>
                          <Tooltip
                            content={isRatio ? "按比例" : "平分"}
                            align="end"
                          >
                            <button
                              type="button"
                              aria-label={isRatio ? "按比例" : "平分"}
                              onClick={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  items: prev.items.map((entry) =>
                                    entry.id === item.id
                                      ? toggleBillItemMode(entry)
                                      : entry,
                                  ),
                                }));
                              }}
                              className="inline-flex h-8 w-10 items-center justify-center rounded-full bg-[var(--control)] text-[var(--text)] transition-all duration-150 hover:bg-[var(--control-hover)] active:scale-90"
                            >
                              {isRatio ? (
                                <RatioIcon className="h-[15px] w-[15px]" />
                              ) : (
                                <EqualIcon className="h-[15px] w-[15px]" />
                              )}
                            </button>
                          </Tooltip>
                        </div>

                        <div className="divide-y divide-[var(--line)]/60">
                          {draft.members.map((member) => {
                            const weight = item.weights[member.id] ?? 0;
                            const shareAmount = itemShares
                              ? (itemShares[member.id] ?? 0)
                              : null;

                            return (
                              <div
                                key={member.id}
                                className="flex min-h-[44px] items-center justify-between gap-2 py-1.5"
                              >
                                <span className="min-w-0 flex-1 truncate text-[14px] text-[var(--text)]">
                                  {member.name}
                                  {draft.payerId === member.id ? (
                                    <span className="ml-1.5 text-[12px] text-[var(--faint)]">
                                      我
                                    </span>
                                  ) : null}
                                </span>

                                <div className="flex shrink-0 items-center gap-2.5">
                                  <span className="min-w-[56px] text-right text-[13px] tabular-nums text-[var(--muted)]">
                                    {shareAmount === null
                                      ? "—"
                                      : formatAmount(shareAmount)}
                                  </span>

                                  {isRatio ? (
                                    <Stepper
                                      value={weight}
                                      min={0}
                                      max={99}
                                      editable
                                      ariaLabel={`${item.name} ${member.name} 份數`}
                                      onChange={(next) => {
                                        setDraft((prev) => ({
                                          ...prev,
                                          items: prev.items.map((entry) =>
                                            entry.id === item.id
                                              ? setBillItemRatioWeight(
                                                  entry,
                                                  member.id,
                                                  next,
                                                )
                                              : entry,
                                          ),
                                        }));
                                        clearSplitError(item.id);
                                      }}
                                    />
                                  ) : (
                                    <button
                                      type="button"
                                      role="checkbox"
                                      aria-checked={weight > 0}
                                      aria-label={`${item.name} ${member.name}`}
                                      onClick={() => {
                                        setDraft((prev) => ({
                                          ...prev,
                                          items: prev.items.map((entry) =>
                                            entry.id === item.id
                                              ? toggleBillItemEqualMember(
                                                  entry,
                                                  member.id,
                                                )
                                              : entry,
                                          ),
                                        }));
                                        clearSplitError(item.id);
                                      }}
                                      className={`flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] border-[1.5px] transition-all duration-150 active:scale-90 ${
                                        weight > 0
                                          ? "border-[var(--text)] bg-[var(--text)] text-[#111113]"
                                          : "border-[var(--faint)] bg-transparent text-transparent"
                                      }`}
                                    >
                                      {weight > 0 ? (
                                        <CheckIcon className="h-3.5 w-3.5 stroke-[3] check-draw" />
                                      ) : null}
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </Collapsible>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex-1" />

        <div className="sticky bottom-0 -mx-5 border-t border-[var(--line)]/70 bg-[var(--bg)]/90 px-5 pt-3 pb-[max(16px,env(safe-area-inset-bottom))] backdrop-blur-md">
          <button
            type="button"
            onClick={handleNextFromSplit}
            className="btn-base btn-primary w-full"
          >
            下一步
          </button>
        </div>
      </div>
    );
  }

  const draftSummary = calculateBillDraftSummary(draft);
  const eligibleRoundUpSet = new Set(
    draftSummary?.roundUpEligibleMemberIds ?? [],
  );
  const activeRoundUpIds = draftSummary
    ? resolveBillRoundUpMemberIds(draft, draftSummary)
    : [];
  const roundUpModeLabel: Record<BillRoundUpMode, string> = {
    payer: "付款人吸收",
    fill: "補到沒有缺額",
    all: "被捨去的人都多付",
    custom: "自訂",
  };

  return (
    <form
      key="bill-options"
      onSubmit={handleSubmit}
      noValidate
      className="flex flex-1 flex-col page-enter"
    >
      {header}

      <h1
        className="stagger-item mb-5 text-[28px] font-bold leading-[1.2] tracking-[-0.015em]"
        style={{ ["--i" as string]: 0 }}
      >
        確認明細
      </h1>

      {draftSummary ? (
        <section
          aria-label="每人金額"
          className="stagger-item mb-6 divide-y divide-[var(--line)] border-t border-b border-[var(--line)]"
          style={{ ["--i" as string]: 1 }}
        >
          {draft.members.map((member) => {
            const isPayer = draft.payerId === member.id;
            const amount = draftSummary.memberTotals[member.id] ?? 0;
            const rawAmount = draftSummary.memberRawTotals[member.id] ?? amount;
            const canRoundUp = !isPayer && eligibleRoundUpSet.has(member.id);

            return (
              <div
                key={member.id}
                className="flex min-h-[50px] items-center justify-between gap-3 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="min-w-0 truncate text-[15px] text-[var(--text)]">
                    {member.name}
                  </span>
                  {isPayer ? (
                    <span className="shrink-0 text-[12px] text-[var(--faint)]">
                      我
                    </span>
                  ) : canRoundUp ? (
                    <span className="shrink-0 text-[12px] tabular-nums text-[var(--faint)]">
                      {formatAmount(rawAmount)}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-3">
                  <span className="min-w-[56px] text-right text-[15px] font-semibold tabular-nums text-[var(--text)]">
                    {formatAmount(amount)}
                  </span>
                </div>
              </div>
            );
          })}

          <div className="flex min-h-[46px] items-center justify-between py-2 text-[14px]">
            <span className="text-[var(--faint)]">
              總額
              {draft.serviceFeeEnabled && draftSummary.serviceFee !== 0
                ? `（含服務費 ${formatAmount(draftSummary.serviceFee)}）`
                : ""}
            </span>
            <span className="font-bold tabular-nums text-[var(--text)]">
              {formatAmount(draftSummary.total)}
            </span>
          </div>
        </section>
      ) : null}

      <div
        className="stagger-item divide-y divide-[var(--line)] border-t border-b border-[var(--line)] pb-2"
        style={{ ["--i" as string]: 2 }}
      >
        {draftSummary && draftSummary.roundUpEligibleMemberIds.length > 0 ? (
          <div className="py-1">
            <Collapsible
              label="差額處理"
              summary={`${
                draftSummary.shortfall > 0
                  ? `缺額 ${formatAmount(draftSummary.shortfall)}・`
                  : ""
              }${roundUpModeLabel[draft.roundUpMode]}`}
            >
              <div className="pb-2">
                <div
                  role="radiogroup"
                  aria-label="差額處理"
                  className="divide-y divide-[var(--line)]"
                >
                  {(["payer", "fill", "all"] as const).map((mode) => {
                    const selected = draft.roundUpMode === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() =>
                          setDraft((prev) => setBillRoundUpMode(prev, mode))
                        }
                        className="flex min-h-[44px] w-full items-center justify-between gap-3 text-left text-[14px] text-[var(--text)]"
                      >
                        <span>{roundUpModeLabel[mode]}</span>
                        <span
                          className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] ${
                            selected
                              ? "border-[var(--text)]"
                              : "border-[var(--faint)]"
                          }`}
                        >
                          {selected ? (
                            <span className="h-2 w-2 rounded-full bg-[var(--text)]" />
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2 divide-y divide-[var(--line)] border-t border-[var(--line)]">
                  {draft.members
                    .filter(
                      (member) =>
                        member.id !== draft.payerId &&
                        eligibleRoundUpSet.has(member.id),
                    )
                    .map((member) => {
                      const checked = activeRoundUpIds.includes(member.id);
                      return (
                        <button
                          key={member.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          onClick={() =>
                            setDraft((prev) =>
                              toggleBillMemberRoundUp(
                                prev,
                                member.id,
                                activeRoundUpIds,
                              ),
                            )
                          }
                          className="flex min-h-[44px] w-full items-center justify-between gap-3 text-left text-[14px] text-[var(--text)]"
                        >
                          <span className="min-w-0 truncate">{member.name}</span>
                          <span className="flex shrink-0 items-center gap-3">
                            <span className="text-[13px] tabular-nums text-[var(--faint)]">
                              {formatAmount(
                                draftSummary.memberRawTotals[member.id] ?? 0,
                              )}
                            </span>
                            <span
                              className={`flex h-[20px] w-[20px] items-center justify-center rounded-[6px] border-[1.5px] transition-all duration-150 ${
                                checked
                                  ? "border-[var(--text)] bg-[var(--text)]"
                                  : "border-[var(--faint)] bg-transparent"
                              }`}
                            />
                          </span>
                        </button>
                      );
                    })}
                </div>
              </div>
            </Collapsible>
          </div>
        ) : null}

        <div className="py-1">
          <Collapsible
            label="服務費"
            variant="switch"
            open={draft.serviceFeeEnabled}
            onOpenChange={(nextOpen) => {
              setDraft((prev) => ({ ...prev, serviceFeeEnabled: nextOpen }));
              if (!nextOpen && fieldErrors.serviceFee) {
                setFieldErrors((prev) => ({ ...prev, serviceFee: undefined }));
              }
            }}
          >
            <div className="pb-2">
              <div className="flex items-center gap-2.5">
                <div className="w-24 shrink-0">
                  <input
                    type="text"
                    inputMode="decimal"
                    value={draft.serviceFeeText}
                    onChange={(event) => {
                      setDraft((prev) => ({
                        ...prev,
                        serviceFeeText: event.target.value,
                      }));
                      if (fieldErrors.serviceFee) {
                        setFieldErrors((prev) => ({
                          ...prev,
                          serviceFee: undefined,
                        }));
                      }
                    }}
                    aria-label="服務費百分比"
                    className="input-field h-11 px-3 text-right"
                  />
                </div>
                <span className="text-[15px] text-[var(--muted)]">%</span>
              </div>
              {fieldErrors.serviceFee ? (
                <p className="mt-1.5 text-[13px] text-[var(--bad)]" role="alert">
                  {fieldErrors.serviceFee}
                </p>
              ) : null}
            </div>
          </Collapsible>
        </div>

        <div className="py-1">
          <Collapsible
            label="匿名投票"
            variant="switch"
            open={draft.signalEnabled}
            onOpenChange={(nextOpen) => {
              setDraft((prev) => ({ ...prev, signalEnabled: nextOpen }));
              if (!nextOpen && fieldErrors.signal) {
                setFieldErrors((prev) => ({ ...prev, signal: undefined }));
              }
            }}
          >
            <div className="pb-3">
              {draft.members.length < MIN_QUESTION_MEMBERS ? (
                <Banner tone="warning">
                  至少 {MIN_QUESTION_MEMBERS} 人才能加匿名投票
                </Banner>
              ) : (
                <QuestionDraftList
                  questions={draft.questions}
                  expectedTotal={draft.members.length}
                  templates={templates}
                  openThresholdIds={openThresholdIds}
                  onToggleThreshold={(id, open) =>
                    setOpenThresholdIds((prev) => ({ ...prev, [id]: open }))
                  }
                  questionErrors={signalErrors?.questions ?? {}}
                  formError={signalErrors?.form}
                  onAddQuestion={() => {
                    const currentDraft = ensureBillDraftLoaded();
                    if (currentDraft.questions.length >= MAX_ROOM_QUESTIONS) {
                      return;
                    }
                    const id = `bq-${getNextDraftSeq(currentDraft.questions, "bq-", 2)}`;
                    setDraft((prev) => ({
                      ...prev,
                      questions: [...prev.questions, createDraftQuestion(id)],
                    }));
                  }}
                  onRemoveQuestion={(id) => {
                    if (draft.questions.length <= 1) {
                      return;
                    }
                    setDraft((prev) => ({
                      ...prev,
                      questions: prev.questions.filter((q) => q.id !== id),
                    }));
                    setOpenThresholdIds((prev) => {
                      if (!(id in prev)) {
                        return prev;
                      }
                      const next = { ...prev };
                      delete next[id];
                      return next;
                    });
                  }}
                  onUpdateQuestion={(id, updater) => {
                    setDraft((prev) => ({
                      ...prev,
                      questions: prev.questions.map((q) =>
                        q.id === id ? updater(q) : q,
                      ),
                    }));
                    setFieldErrors((prev) => {
                      if (!prev.signal || !("questions" in prev.signal)) {
                        return prev;
                      }
                      if (!prev.signal.questions[id] && !prev.signal.form) {
                        return prev;
                      }
                      const nextQuestions = { ...prev.signal.questions };
                      delete nextQuestions[id];
                      return {
                        ...prev,
                        signal:
                          Object.keys(nextQuestions).length > 0
                            ? { questions: nextQuestions }
                            : undefined,
                      };
                    });
                  }}
                />
              )}
            </div>
          </Collapsible>
        </div>

        <div className="py-1">
          <Collapsible
            label="付款資訊"
            variant="switch"
            open={draft.paymentEnabled}
            onOpenChange={(nextOpen) => {
              setDraft((prev) => ({ ...prev, paymentEnabled: nextOpen }));
              if (!nextOpen && fieldErrors.payment) {
                setFieldErrors((prev) => ({ ...prev, payment: undefined }));
              }
            }}
          >
            <div className="grid grid-cols-[100px_1fr] gap-2.5 pb-2">
              <div>
                <label
                  htmlFor="payment-bank-code"
                  className="mb-1 block text-[12px] text-[var(--faint)]"
                >
                  銀行代碼
                </label>
                <input
                  id="payment-bank-code"
                  type="text"
                  inputMode="numeric"
                  maxLength={3}
                  value={draft.bankCode}
                  onChange={(event) => {
                    setDraft((prev) => ({
                      ...prev,
                      bankCode: event.target.value,
                    }));
                    if (fieldErrors.payment?.bankCode) {
                      setFieldErrors((prev) => ({
                        ...prev,
                        payment: prev.payment
                          ? { ...prev.payment, bankCode: undefined }
                          : undefined,
                      }));
                    }
                  }}
                  placeholder="822"
                  aria-invalid={fieldErrors.payment?.bankCode ? true : undefined}
                  className="input-field h-11"
                />
                {fieldErrors.payment?.bankCode ? (
                  <p className="mt-1 text-[12px] text-[var(--bad)]" role="alert">
                    {fieldErrors.payment.bankCode}
                  </p>
                ) : null}
              </div>

              <div className="min-w-0">
                <label
                  htmlFor="payment-account"
                  className="mb-1 block text-[12px] text-[var(--faint)]"
                >
                  帳號
                </label>
                <input
                  id="payment-account"
                  type="text"
                  inputMode="numeric"
                  maxLength={20}
                  value={draft.account}
                  onChange={(event) => {
                    setDraft((prev) => ({
                      ...prev,
                      account: event.target.value,
                    }));
                    if (fieldErrors.payment?.account) {
                      setFieldErrors((prev) => ({
                        ...prev,
                        payment: prev.payment
                          ? { ...prev.payment, account: undefined }
                          : undefined,
                      }));
                    }
                  }}
                  placeholder="0123456789"
                  aria-invalid={fieldErrors.payment?.account ? true : undefined}
                  className="input-field h-11"
                />
                {fieldErrors.payment?.account ? (
                  <p className="mt-1 text-[12px] text-[var(--bad)]" role="alert">
                    {fieldErrors.payment.account}
                  </p>
                ) : null}
              </div>
            </div>
          </Collapsible>
        </div>
      </div>

      <div className="min-h-6 flex-1" />

      <div className="sticky bottom-0 -mx-5 border-t border-[var(--line)]/70 bg-[var(--bg)]/90 px-5 pt-3 pb-[max(16px,env(safe-area-inset-bottom))] backdrop-blur-md">
        {previousStepIssue ? (
          <Banner
            tone="error"
            className="mb-3"
            action={
              <button
                type="button"
                onClick={() => onNavigateStep(previousStepIssue.target, "back")}
                className="text-[13px] font-semibold underline underline-offset-4"
              >
                {previousStepIssue.action}
              </button>
            }
          >
            {previousStepIssue.label}
          </Banner>
        ) : null}
        {submitError ? (
          <Banner tone="error" className="mb-3">
            {submitError}
          </Banner>
        ) : null}
        <button
          type="submit"
          disabled={submitting}
          className="btn-base btn-primary w-full"
        >
          {submitting ? "儲存中" : "儲存"}
        </button>
      </div>
    </form>
  );
}
