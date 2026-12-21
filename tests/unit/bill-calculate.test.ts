import { describe, expect, it } from "vitest";
import { calculateBill } from "@/lib/bill/calculate";
import { formatAmount } from "@/components/bill-view";

/** 決定性亂數產生器（Mulberry32），失敗時可完整重現同一筆帳單。 */
function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function exactRoundHalfUp(num: bigint, den: bigint): number {
  return Number((num * BigInt(2) + den) / (BigInt(2) * den));
}

function exactCeilDiv(num: bigint, den: bigint): number {
  return Number((num + den - BigInt(1)) / den);
}

function exactGcd(a: bigint, b: bigint): bigint {
  let x = a < BigInt(0) ? -a : a;
  let y = b < BigInt(0) ? -b : b;
  while (y !== BigInt(0)) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === BigInt(0) ? BigInt(1) : x;
}

describe("分帳計算", () => {
  it("平分 300 元三人各 100 元，沒有人需要無條件進位", () => {
    const result = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "item-1",
          price: 300,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });

    expect(result.subtotal).toBe(300);
    expect(result.serviceFee).toBe(0);
    expect(result.total).toBe(300);
    expect(result.memberTotals).toEqual({ a: 100, b: 100, c: 100 });
    expect(result.items[0].shares).toEqual({ a: 100, b: 100, c: 100 });
    expect(result.roundUpEligibleMemberIds).toEqual([]);
  });

  it("599 元兩人平分，品項份額顯示 299.5 與 299.5，不出現無條件進位", () => {
    const result = calculateBill({
      memberIds: ["payer", "friend"],
      payerMemberId: "payer",
      serviceFeePct: 0,
      items: [
        {
          id: "shrimp",
          price: 599,
          shares: [
            { memberId: "payer", weight: 1 },
            { memberId: "friend", weight: 1 },
          ],
        },
      ],
    });

    expect(result.items[0].shares).toEqual({ payer: 299.5, friend: 299.5 });
    expect(result.memberRawTotals).toEqual({ payer: 299.5, friend: 299.5 });
    // 非付款人四捨五入（.5 進位）為 300，付款人吸收差額 = 599 - 300 = 299
    expect(result.memberTotals).toEqual({ payer: 299, friend: 300 });
    expect(result.roundUpEligibleMemberIds).toEqual([]);
  });

  it("100 元三人平分：份額 33.33，無條件進位四種組合皆正確且付款人沒有選項", () => {
    const base = {
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "hotpot",
          price: 100,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    };

    const none = calculateBill({ ...base, roundUpMemberIds: [] });
    expect(none.items[0].shares).toEqual({ a: 33.33, b: 33.33, c: 33.33 });
    expect(none.roundUpEligibleMemberIds).toEqual(["b", "c"]);
    expect(none.memberTotals).toEqual({ a: 34, b: 33, c: 33 });

    const onlyB = calculateBill({ ...base, roundUpMemberIds: ["b"] });
    expect(onlyB.memberTotals).toEqual({ a: 33, b: 34, c: 33 });

    const both = calculateBill({ ...base, roundUpMemberIds: ["b", "c"] });
    expect(both.memberTotals).toEqual({ a: 32, b: 34, c: 34 });

    // 即使強制傳入付款人 id，付款人仍吸收差額且不進 eligible
    const withPayerIgnored = calculateBill({
      ...base,
      roundUpMemberIds: ["a", "b"],
    });
    expect(withPayerIgnored.roundUpEligibleMemberIds).toEqual(["b", "c"]);
    expect(withPayerIgnored.memberTotals).toEqual({ a: 33, b: 34, c: 33 });
  });

  it("33.67 這種本來就四捨五入進位的人，不會出現無條件進位選項", () => {
    const result = calculateBill({
      memberIds: ["payer", "b", "c"],
      payerMemberId: "payer",
      serviceFeePct: 0,
      roundUpMemberIds: ["b", "c"],
      items: [
        {
          id: "item-1",
          price: 101,
          shares: [
            { memberId: "payer", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });

    expect(result.items[0].shares).toEqual({ payer: 33.67, b: 33.67, c: 33.67 });
    expect(result.roundUpEligibleMemberIds).toEqual([]);
    expect(result.memberTotals).toEqual({ payer: 33, b: 34, c: 34 });
  });

  it("按比例 4:1:1 與 99:1，0 份的人份額為 0 且沒有無條件進位選項", () => {
    const r1 = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "drinks",
          price: 180,
          shares: [
            { memberId: "a", weight: 4 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    expect(r1.total).toBe(180);
    expect(r1.memberTotals).toEqual({ a: 120, b: 30, c: 30 });
    expect(r1.items[0].shares).toEqual({ a: 120, b: 30, c: 30 });
    expect(r1.roundUpEligibleMemberIds).toEqual([]);

    const r2 = calculateBill({
      memberIds: ["a", "b", "zero"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "ratio-99-1",
          price: 100,
          shares: [
            { memberId: "a", weight: 99 },
            { memberId: "b", weight: 1 },
            { memberId: "zero", weight: 0 },
          ],
        },
      ],
    });
    expect(r2.items[0].shares).toEqual({ a: 99, b: 1, zero: 0 });
    expect(r2.memberTotals).toEqual({ a: 99, b: 1, zero: 0 });
    expect(r2.roundUpEligibleMemberIds).toEqual([]);

    // 除不盡的 99:1:0（101 元）：0 份者仍為 0 且無無條件進位選項
    const r3 = calculateBill({
      memberIds: ["a", "b", "zero"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "ratio-99-1-odd",
          price: 101,
          shares: [
            { memberId: "a", weight: 99 },
            { memberId: "b", weight: 1 },
            { memberId: "zero", weight: 0 },
          ],
        },
      ],
    });
    expect(r3.items[0].shares).toEqual({ a: 99.99, b: 1.01, zero: 0 });
    expect(r3.roundUpEligibleMemberIds).toEqual(["b"]);
    expect(r3.memberTotals).toEqual({ a: 100, b: 1, zero: 0 });
  });

  it("處理價格 0 元、1 元多人分與 100000 元", () => {
    const zero = calculateBill({
      memberIds: ["a", "b"],
      payerMemberId: "a",
      serviceFeePct: 10,
      items: [
        {
          id: "free",
          price: 0,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
          ],
        },
      ],
    });
    expect(zero.total).toBe(0);
    expect(zero.memberTotals).toEqual({ a: 0, b: 0 });
    expect(zero.roundUpEligibleMemberIds).toEqual([]);

    const oneDollar = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "coin",
          price: 1,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    // 1 / 3 = 0.333... -> rounded 0, was rounded down -> eligible!
    expect(oneDollar.items[0].shares).toEqual({ a: 0.33, b: 0.33, c: 0.33 });
    expect(oneDollar.roundUpEligibleMemberIds).toEqual(["b", "c"]);
    expect(oneDollar.memberTotals).toEqual({ a: 1, b: 0, c: 0 });

    const oneDollarRoundedUp = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0,
      roundUpMemberIds: ["b", "c"],
      items: oneDollar.items.map((item) => ({
        id: item.itemId,
        price: 1,
        shares: [
          { memberId: "a", weight: 1 },
          { memberId: "b", weight: 1 },
          { memberId: "c", weight: 1 },
        ],
      })),
    });
    expect(oneDollarRoundedUp.memberTotals).toEqual({ a: -1, b: 1, c: 1 });

    const maxPrice = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0,
      roundUpMemberIds: ["b"],
      items: [
        {
          id: "max",
          price: 100000,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    expect(maxPrice.items[0].shares).toEqual({
      a: 33333.33,
      b: 33333.33,
      c: 33333.33,
    });
    expect(maxPrice.roundUpEligibleMemberIds).toEqual(["b", "c"]);
    expect(maxPrice.memberTotals).toEqual({
      a: 33333,
      b: 33334,
      c: 33333,
    });
  });

  it("單人分與只有付款人和另一人的帳單", () => {
    const solo = calculateBill({
      memberIds: ["a"],
      payerMemberId: "a",
      serviceFeePct: 10,
      items: [{ id: "solo", price: 100, shares: [{ memberId: "a", weight: 1 }] }],
    });
    expect(solo.total).toBe(110);
    expect(solo.memberTotals).toEqual({ a: 110 });
    expect(solo.roundUpEligibleMemberIds).toEqual([]);

    const pair = calculateBill({
      memberIds: ["a", "b"],
      payerMemberId: "a",
      serviceFeePct: 0,
      items: [
        {
          id: "pair",
          price: 200,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 2 },
          ],
        },
      ],
    });
    // a: 66.67, b: 133.33 -> b 被捨去可無條件進位
    expect(pair.items[0].shares).toEqual({ a: 66.67, b: 133.33 });
    expect(pair.roundUpEligibleMemberIds).toEqual(["b"]);
    expect(pair.memberTotals).toEqual({ a: 67, b: 133 });
  });

  it("服務費 0%、10%、100% 與兩位小數：無條件進位是對加完服務費之後的金額", () => {
    // 100 元三人平分，加 10% = 110，每人 36.67 -> 進位成 37，所以沒有無條件進位選項
    const fee10 = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 10,
      items: [
        {
          id: "meal",
          price: 100,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    expect(fee10.total).toBe(110);
    // 品項未含服務費時每人 33.33，但加 10% 後每人 36.67（四捨五入進位），不應出現選項！
    expect(fee10.items[0].shares).toEqual({ a: 33.33, b: 33.33, c: 33.33 });
    expect(fee10.memberRawTotals).toEqual({ a: 36.67, b: 36.67, c: 36.67 });
    expect(fee10.roundUpEligibleMemberIds).toEqual([]);
    expect(fee10.memberTotals).toEqual({ a: 36, b: 37, c: 37 });

    // 加 100% 服務費：100 -> 200，每人 66.67 -> 無條件進位不需要出現
    const fee100 = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 100,
      items: [
        {
          id: "meal",
          price: 100,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    expect(fee100.total).toBe(200);
    expect(fee100.memberRawTotals).toEqual({ a: 66.67, b: 66.67, c: 66.67 });
    expect(fee100.roundUpEligibleMemberIds).toEqual([]);
    expect(fee100.memberTotals).toEqual({ a: 66, b: 67, c: 67 });

    // 兩位小數服務費 12.34%：100 * 1.1234 = 112.34 -> total 112，每人 37.4466... -> 捨去成 37，可無條件進位
    const feeDecimal = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 12.34,
      roundUpMemberIds: ["b"],
      items: [
        {
          id: "meal",
          price: 100,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    expect(feeDecimal.total).toBe(112);
    expect(feeDecimal.memberRawTotals).toEqual({ a: 37.45, b: 37.45, c: 37.45 });
    expect(feeDecimal.roundUpEligibleMemberIds).toEqual(["b", "c"]);
    expect(feeDecimal.memberTotals).toEqual({ a: 37, b: 38, c: 37 });

    // 邊緣情況：100 元三人平分 + 0.49% -> 精確值 33.4966... 被捨去成 33（依精確分數判斷，不用顯示值 33.5）
    const feeEdge = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: "a",
      serviceFeePct: 0.49,
      items: [
        {
          id: "meal",
          price: 100,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });
    expect(feeEdge.memberRawTotals).toEqual({ a: 33.5, b: 33.5, c: 33.5 });
    expect(feeEdge.roundUpEligibleMemberIds).toEqual(["b", "c"]);
    expect(feeEdge.memberTotals).toEqual({ a: 34, b: 33, c: 33 });
  });

  it("無付款人時每個人各自四捨五入（或無條件進位），無人吸收差額", () => {
    const result = calculateBill({
      memberIds: ["a", "b", "c"],
      payerMemberId: null,
      serviceFeePct: 0,
      roundUpMemberIds: ["b"],
      items: [
        {
          id: "item-1",
          price: 100,
          shares: [
            { memberId: "a", weight: 1 },
            { memberId: "b", weight: 1 },
            { memberId: "c", weight: 1 },
          ],
        },
      ],
    });

    // 現有規則：無付款人時每人都視為一般成員，各自 roundHalfUp 或 ceilDiv，差額不歸任何人
    expect(result.roundUpEligibleMemberIds).toEqual(["a", "b", "c"]);
    expect(result.memberTotals).toEqual({ a: 33, b: 34, c: 33 });
  });

  it("無品項時所有金額為 0", () => {
    const result = calculateBill({
      memberIds: ["a", "b"],
      payerMemberId: "a",
      serviceFeePct: 10,
      items: [],
    });

    expect(result).toEqual({
      subtotal: 0,
      serviceFee: 0,
      total: 0,
      memberTotals: { a: 0, b: 0 },
      memberRawTotals: { a: 0, b: 0 },
      roundUpEligibleMemberIds: [],
      shortfall: 0,
      roundUpFillMemberIds: [],
      items: [],
    });
  });

  it("100 個品項與 200 個人的大型帳單加總正確", () => {
    const memberIds = Array.from({ length: 200 }, (_, i) => `m${i}`);
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `item-${i}`,
      price: (i + 1) * 137,
      shares: memberIds.map((memberId, mIdx) => ({
        memberId,
        weight: (mIdx + i) % 5,
      })),
    }));

    const result = calculateBill({
      memberIds,
      payerMemberId: "m0",
      serviceFeePct: 10,
      roundUpMemberIds: ["m1", "m2", "m3"],
      items,
    });

    const sum = Object.values(result.memberTotals).reduce((a, b) => a + b, 0);
    expect(sum).toBe(result.total);
    expect(result.items).toHaveLength(100);
  });

  it("品項所有份數都是 0 或資料不合法時拋出錯誤", () => {
    expect(() =>
      calculateBill({
        memberIds: ["a", "b"],
        payerMemberId: "a",
        serviceFeePct: 0,
        items: [
          {
            id: "zero",
            price: 100,
            shares: [
              { memberId: "a", weight: 0 },
              { memberId: "b", weight: 0 },
            ],
          },
        ],
      }),
    ).toThrow(/positive share/);

    expect(() =>
      calculateBill({
        memberIds: ["a", "b"],
        payerMemberId: "a",
        serviceFeePct: 101,
        items: [],
      }),
    ).toThrow(/serviceFeePct/);

    expect(() =>
      calculateBill({
        memberIds: ["a", "b"],
        payerMemberId: "a",
        serviceFeePct: 0,
        items: [{ id: "bad", price: 12.5, shares: [{ memberId: "a", weight: 1 }] }],
      }),
    ).toThrow(/price/);

    expect(() =>
      calculateBill({
        memberIds: ["a", "b"],
        payerMemberId: "a",
        serviceFeePct: 0,
        items: [{ id: "bad", price: 100, shares: [{ memberId: "a", weight: 1.5 }] }],
      }),
    ).toThrow(/weight/);

    expect(() =>
      calculateBill({
        memberIds: ["a", "b"],
        payerMemberId: "a",
        serviceFeePct: 10.125,
        items: [],
      }),
    ).toThrow(/serviceFeePct/);

    expect(() =>
      calculateBill({
        memberIds: ["a", "b"],
        payerMemberId: "a",
        serviceFeePct: 0,
        items: [{ id: "huge", price: 1e20, shares: [{ memberId: "a", weight: 1 }] }],
      }),
    ).toThrow(/price/);
  });

  it("小數兩位顯示全站一致", () => {
    expect(formatAmount(146.3333333)).toBe("146.33");
    expect(formatAmount(299.5)).toBe("299.5");
    expect(formatAmount(120)).toBe("120");
    expect(formatAmount(100000)).toBe("100,000");
    expect(formatAmount(1234.5)).toBe("1,234.5");
    expect(formatAmount(0)).toBe("0");
    expect(formatAmount(-0)).toBe("0");
    expect(formatAmount(-33.33)).toBe("-33.33");
  });

  it("隨機產生 10,000 筆帳單逐筆檢查不變量", () => {
    const rng = createRng(20261221);
    const FEE_SCALE = BigInt(10000);

    for (let trial = 0; trial < 10_000; trial += 1) {
      const memberCount = 2 + Math.floor(rng() * 14);
      const memberIds = Array.from({ length: memberCount }, (_, i) => `m${i}`);
      const hasPayer = rng() >= 0.05;
      const payerIndex = hasPayer ? Math.floor(rng() * memberCount) : -1;
      const payerMemberId = hasPayer ? memberIds[payerIndex] : null;
      const itemCount = Math.floor(rng() * 8);
      const serviceFeePct =
        rng() < 0.3 ? 0 : Math.floor(rng() * 10001) / 100;

      const items = Array.from({ length: itemCount }, (_, i) => {
        const price = Math.floor(rng() * 100001);
        const maxW = rng() < 0.15 ? 100 : 10;
        const weights: number[] = memberIds.map(() =>
          rng() < 0.3 ? 0 : Math.floor(rng() * maxW),
        );
        if (!weights.some((w) => w > 0)) {
          weights[Math.floor(rng() * memberCount)] = 1;
        }
        return {
          id: `i${i}`,
          price,
          shares: memberIds.map((memberId, idx) => ({
            memberId,
            weight: weights[idx],
          })),
        };
      });

      const roundUpMemberIds = memberIds.filter(() => rng() < 0.35);
      const input = {
        memberIds,
        payerMemberId,
        serviceFeePct,
        roundUpMemberIds,
        items,
      };
      const result = calculateBill(input);

      // 1. 服務費與總額一致，有付款人時全部人加起來等於總額
      if (result.serviceFee !== result.total - result.subtotal) {
        throw new Error(
          `Trial ${trial} serviceFee mismatch: input=${JSON.stringify(input)}`,
        );
      }
      if (hasPayer) {
        const sumTotals = memberIds.reduce(
          (acc, id) => acc + result.memberTotals[id],
          0,
        );
        if (sumTotals !== result.total) {
          throw new Error(
            `Trial ${trial} total mismatch: sum=${sumTotals}, total=${result.total}, input=${JSON.stringify(input)}`,
          );
        }
      }

      // 2. 獨立以 BigInt 驗算每人金額與品項份額
      const rawMap = new Map<string, { num: bigint; den: bigint }>();
      for (const id of memberIds) {
        rawMap.set(id, { num: BigInt(0), den: BigInt(1) });
      }
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const totalW = item.shares.reduce((s, x) => s + x.weight, 0);
        const calcItem = result.items[i];
        const shareSum = Object.values(calcItem.shares).reduce((a, b) => a + b, 0);
        const activeCount = item.shares.filter((x) => x.weight > 0).length;
        // 每個活躍成員最多差 0.005 元（四捨五入到小數兩位）
        const tolerance = activeCount * 0.005 + 1e-6;
        if (Math.abs(shareSum - item.price) > tolerance) {
          throw new Error(
            `Trial ${trial} item share sum mismatch: shareSum=${shareSum}, price=${item.price}, input=${JSON.stringify(input)}`,
          );
        }

        for (const s of item.shares) {
          if (s.weight === 0) continue;
          const prev = rawMap.get(s.memberId)!;
          const addNum = BigInt(item.price) * BigInt(s.weight);
          const addDen = BigInt(totalW);
          const n = prev.num * addDen + addNum * prev.den;
          const d = prev.den * addDen;
          const g = exactGcd(n, d);
          rawMap.set(s.memberId, { num: n / g, den: d / g });
        }
      }

      const feeBps = BigInt(Math.round(serviceFeePct * 100));
      const feeMult = FEE_SCALE + feeBps;
      const eligibleSet = new Set(result.roundUpEligibleMemberIds);
      const selectedSet = new Set(roundUpMemberIds);
      let nonPayerSum = 0;

      for (const id of memberIds) {
        if (id === payerMemberId) {
          if (eligibleSet.has(id)) {
            throw new Error(
              `Trial ${trial} payer marked eligible: input=${JSON.stringify(input)}`,
            );
          }
          continue;
        }
        const raw = rawMap.get(id)!;
        const fn = raw.num * feeMult;
        const fd = raw.den * FEE_SCALE;
        const rounded = exactRoundHalfUp(fn, fd);
        const ceiled = exactCeilDiv(fn, fd);
        const wasDown = fn > BigInt(rounded) * fd;

        if (eligibleSet.has(id) !== wasDown) {
          throw new Error(
            `Trial ${trial} eligibility mismatch for ${id}: expected=${wasDown}, got=${eligibleSet.has(id)}, input=${JSON.stringify(input)}`,
          );
        }

        const expected =
          wasDown && selectedSet.has(id) ? ceiled : rounded;
        if (result.memberTotals[id] !== expected) {
          throw new Error(
            `Trial ${trial} member ${id} mismatch: expected=${expected}, got=${result.memberTotals[id]}, input=${JSON.stringify(input)}`,
          );
        }
        nonPayerSum += expected;
      }

      if (hasPayer && payerMemberId !== null) {
        if (result.memberTotals[payerMemberId] !== result.total - nonPayerSum) {
          throw new Error(
            `Trial ${trial} payer diff mismatch: input=${JSON.stringify(input)}`,
          );
        }
      }
    }
  });

  describe("缺額與補到沒有缺額", () => {
    const equalBill = (price: number, n: number, payerIndex = 0, fee = 0) => {
      const ids = Array.from({ length: n }, (_, i) => `m${i}`);
      return {
        memberIds: ids,
        payerMemberId: ids[payerIndex],
        serviceFeePct: fee,
        items: [
          {
            id: "i",
            price,
            shares: ids.map((memberId) => ({ memberId, weight: 1 })),
          },
        ],
      };
    };

    it("100 元三人分：缺額 0.67，只補名單前面的一個人", () => {
      const r = calculateBill(equalBill(100, 3));
      expect(r.shortfall).toBe(0.67);
      expect(r.roundUpFillMemberIds).toEqual(["m1"]);
    });

    it("599 元兩人分：各 299.5，乙進位成 300，付款人付 299，沒有缺額", () => {
      const r = calculateBill(equalBill(599, 2));
      expect(r.items[0].shares).toEqual({ m0: 299.5, m1: 299.5 });
      expect(r.memberTotals).toEqual({ m0: 299, m1: 300 });
      expect(r.shortfall).toBe(0);
      expect(r.roundUpEligibleMemberIds).toEqual([]);
    });

    it("付款人沒有多付時缺額是 0，沒有人要補", () => {
      // 101 元三人分：33.67 都四捨五入進位成 34，付款人付 33
      const r = calculateBill(equalBill(101, 3));
      expect(r.shortfall).toBe(0);
      expect(r.roundUpFillMemberIds).toEqual([]);
    });

    it("缺額最高的人先補，一樣高照名單順序", () => {
      // 乙份額 1.4（捨去 0.4），丙份額 1.3（捨去 0.3），丁份額 1.3（捨去 0.3），付款人 1.0
      const r = calculateBill({
        memberIds: ["a", "b", "c", "d"],
        payerMemberId: "a",
        serviceFeePct: 0,
        items: [
          {
            id: "x",
            price: 5,
            shares: [
              { memberId: "a", weight: 10 },
              { memberId: "b", weight: 14 },
              { memberId: "c", weight: 13 },
              { memberId: "d", weight: 13 },
            ],
          },
        ],
      });
      expect(r.roundUpEligibleMemberIds).toEqual(["b", "c", "d"]);
      expect(r.shortfall).toBe(1);
      expect(r.roundUpFillMemberIds).toEqual(["b"]);
      const filled = calculateBill({
        memberIds: ["a", "b", "c", "d"],
        payerMemberId: "a",
        serviceFeePct: 0,
        roundUpMemberIds: r.roundUpFillMemberIds,
        items: [
          {
            id: "x",
            price: 5,
            shares: [
              { memberId: "a", weight: 10 },
              { memberId: "b", weight: 14 },
              { memberId: "c", weight: 13 },
              { memberId: "d", weight: 13 },
            ],
          },
        ],
      });
      expect(Object.values(filled.memberTotals).reduce((x, y) => x + y, 0)).toBe(5);
    });

    it("沒有付款人時缺額是 0", () => {
      const r = calculateBill({ ...equalBill(100, 3), payerMemberId: null });
      expect(r.shortfall).toBe(0);
      expect(r.roundUpFillMemberIds).toEqual([]);
    });

    it("隨機帳單：補完後總額不變，付款人不再多付，而且沒有多補", () => {
      const rng = createRng(20261221);
      for (let round = 0; round < 3000; round += 1) {
        const n = 2 + Math.floor(rng() * 9);
        const price = 1 + Math.floor(rng() * 5000);
        const fee = [0, 10, 12.34, 0.49][Math.floor(rng() * 4)];
        const payerIndex = Math.floor(rng() * n);
        const input = equalBill(price, n, payerIndex, fee);
        input.items[0].shares = input.items[0].shares.map((share) => ({
          ...share,
          weight: Math.floor(rng() * 4),
        }));
        if (input.items[0].shares.every((share) => share.weight === 0)) {
          input.items[0].shares[0].weight = 1;
        }
        const base = calculateBill(input);
        const filled = calculateBill({
          ...input,
          roundUpMemberIds: base.roundUpFillMemberIds,
        });
        const label = JSON.stringify({ round, n, price, fee, payerIndex });
        expect(
          Object.values(filled.memberTotals).reduce((x, y) => x + y, 0),
          label,
        ).toBe(filled.total);
        expect(base.roundUpFillMemberIds.length, label).toBeLessThanOrEqual(
          base.roundUpEligibleMemberIds.length,
        );
        const payerId = input.memberIds[payerIndex];
        const payerFair = filled.memberRawTotals[payerId];
        const afterShort = filled.memberTotals[payerId] - payerFair;
        if (base.roundUpFillMemberIds.length < base.roundUpEligibleMemberIds.length) {
          expect(afterShort, label).toBeLessThanOrEqual(0.005);
        }
        if (base.roundUpFillMemberIds.length > 0) {
          const oneLess = calculateBill({
            ...input,
            roundUpMemberIds: base.roundUpFillMemberIds.slice(0, -1),
          });
          expect(
            oneLess.memberTotals[payerId] - oneLess.memberRawTotals[payerId],
            label,
          ).toBeGreaterThan(-0.005);
        }
      }
    });
  });
});
