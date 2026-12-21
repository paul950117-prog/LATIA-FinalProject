export interface BillItemInput {
  id: string;
  price: number;
  shares: ReadonlyArray<{ memberId: string; weight: number }>;
}

export interface CalculateBillInput {
  memberIds: ReadonlyArray<string>;
  payerMemberId: string | null;
  items: ReadonlyArray<BillItemInput>;
  serviceFeePct: number;
  roundUpMemberIds?: ReadonlyArray<string>;
}

export interface BillItemCalculation {
  itemId: string;
  price: number;
  totalWeight: number;
  shares: Record<string, number>;
}

export interface BillCalculationResult {
  subtotal: number;
  serviceFee: number;
  total: number;
  memberTotals: Record<string, number>;
  /** 每個成員加完服務費、尚未進位到整數前的實際金額（到小數點後兩位）。 */
  memberRawTotals: Record<string, number>;
  /** 非付款人且被捨去（可切換無條件進位）的成員 ID。 */
  roundUpEligibleMemberIds: string[];
  /**
   * 付款人比自己的實際份額多付的金額（到小數點後兩位），不含任何無條件進位。
   * 沒有付款人或付款人沒有多付時為 0。
   */
  shortfall: number;
  /**
   * 「補到沒有缺額」要進位的成員 ID：從被捨去金額最高的開始，
   * 金額一樣照名單順序，進位到缺額小於等於 0 為止。
   */
  roundUpFillMemberIds: string[];
  items: BillItemCalculation[];
}

interface Fraction {
  num: bigint;
  den: bigint;
}

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const HUNDRED = BigInt(100);
const TWO_HUNDRED = BigInt(200);
const FEE_SCALE = BigInt(10000);

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < ZERO ? -a : a;
  let y = b < ZERO ? -b : b;
  while (y !== ZERO) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === ZERO ? ONE : x;
}

function addFractions(a: Fraction, b: Fraction): Fraction {
  const num = a.num * b.den + b.num * a.den;
  const den = a.den * b.den;
  const divisor = gcd(num, den);
  return { num: num / divisor, den: den / divisor };
}

/** 以 BigInt 精確執行四捨五入到整數元（非負值採 .5 進位）。 */
function roundHalfUp(num: bigint, den: bigint): number {
  if (den <= ZERO) {
    throw new Error("Denominator must be positive");
  }
  if (num >= ZERO) {
    return normalizeZero(Number((num * TWO + den) / (TWO * den)));
  }
  return normalizeZero(-Number(((-num) * TWO + den) / (TWO * den)));
}

/** 以 BigInt 精確執行無條件進位到整數元。 */
function ceilDiv(num: bigint, den: bigint): number {
  if (den <= ZERO) {
    throw new Error("Denominator must be positive");
  }
  if (num >= ZERO) {
    return normalizeZero(Number((num + den - ONE) / den));
  }
  return normalizeZero(-Number((-num) / den));
}

/** 以 BigInt 精確執行四捨五入到小數點後兩位。 */
function roundToTwoDecimals(num: bigint, den: bigint): number {
  if (den <= ZERO) {
    throw new Error("Denominator must be positive");
  }
  if (num >= ZERO) {
    return normalizeZero(Number((num * TWO_HUNDRED + den) / (TWO * den)) / Number(HUNDRED));
  }
  return normalizeZero(-Number(((-num) * TWO_HUNDRED + den) / (TWO * den)) / Number(HUNDRED));
}

/**
 * 計算每個品項的實際份額（小數兩位）與總帳單（含服務費、無條件進位與付款人差額）的應付整數金額。
 * 付款人吸收差額，極端小額多人分帳時可能為負數。
 */
export function calculateBill(input: CalculateBillInput): BillCalculationResult {
  const { memberIds, payerMemberId, items, serviceFeePct, roundUpMemberIds } = input;

  if (
    !Number.isFinite(serviceFeePct) ||
    serviceFeePct < 0 ||
    serviceFeePct > 100 ||
    Math.abs(serviceFeePct * 100 - Math.round(serviceFeePct * 100)) >= 1e-9
  ) {
    throw new Error("serviceFeePct must be between 0 and 100 with at most 2 decimals");
  }

  const memberSet = new Set<string>();
  for (const id of memberIds) {
    if (memberSet.has(id)) {
      throw new Error(`Duplicate memberId: ${id}`);
    }
    memberSet.add(id);
  }

  const memberSubtotals = new Map<string, Fraction>();
  for (const id of memberIds) {
    memberSubtotals.set(id, { num: ZERO, den: ONE });
  }

  let subtotalBig = ZERO;
  const calculatedItems: BillItemCalculation[] = [];

  for (const item of items) {
    if (!Number.isSafeInteger(item.price) || item.price < 0) {
      throw new Error(`Invalid item price for ${item.id}`);
    }

    const weightByMember = new Map<string, number>();
    let totalWeight = 0;

    for (const share of item.shares) {
      if (!memberSet.has(share.memberId)) {
        throw new Error(`Unknown memberId in item ${item.id}: ${share.memberId}`);
      }
      if (!Number.isSafeInteger(share.weight) || share.weight < 0) {
        throw new Error(`Invalid share weight in item ${item.id}`);
      }
      if (weightByMember.has(share.memberId)) {
        throw new Error(
          `Duplicate memberId in item ${item.id}: ${share.memberId}`,
        );
      }
      weightByMember.set(share.memberId, share.weight);
      totalWeight += share.weight;
    }

    if (totalWeight <= 0) {
      throw new Error(`Item ${item.id} must have at least one positive share`);
    }

    const itemPriceBig = BigInt(item.price);
    subtotalBig += itemPriceBig;
    const totalWeightBig = BigInt(totalWeight);
    const itemShares: Record<string, number> = {};

    for (const memberId of memberIds) {
      const weight = weightByMember.get(memberId) ?? 0;
      if (weight === 0) {
        itemShares[memberId] = 0;
        continue;
      }
      const shareNum = itemPriceBig * BigInt(weight);
      itemShares[memberId] = roundToTwoDecimals(shareNum, totalWeightBig);

      const prev = memberSubtotals.get(memberId)!;
      memberSubtotals.set(
        memberId,
        addFractions(prev, { num: shareNum, den: totalWeightBig }),
      );
    }

    calculatedItems.push({
      itemId: item.id,
      price: item.price,
      totalWeight,
      shares: itemShares,
    });
  }

  const subtotal = Number(subtotalBig);
  if (!Number.isSafeInteger(subtotal)) {
    throw new Error("Bill subtotal exceeds safe integer range");
  }

  const feeBps = BigInt(Math.round(serviceFeePct * 100));
  const feeMultiplierNum = FEE_SCALE + feeBps;
  const total = roundHalfUp(subtotalBig * feeMultiplierNum, FEE_SCALE);
  if (!Number.isSafeInteger(total)) {
    throw new Error("Bill total exceeds safe integer range");
  }
  const serviceFee = total - subtotal;

  const hasPayerInRoom = payerMemberId !== null && memberSet.has(payerMemberId);
  const roundUpSet = new Set(roundUpMemberIds ?? []);
  const memberTotals: Record<string, number> = {};
  const memberRawTotals: Record<string, number> = {};
  const roundUpEligibleMemberIds: string[] = [];
  const roundedOffs: Array<{ memberId: string; num: bigint; den: bigint; order: number }> = [];
  let payerFinal: Fraction | null = null;
  let nonPayerSum = 0;
  let baselineNonPayerSum = 0;

  for (const memberId of memberIds) {
    const raw = memberSubtotals.get(memberId)!;
    const finalNum = raw.num * feeMultiplierNum;
    const finalDen = raw.den * FEE_SCALE;
    memberRawTotals[memberId] = roundToTwoDecimals(finalNum, finalDen);

    if (hasPayerInRoom && memberId === payerMemberId) {
      payerFinal = { num: finalNum, den: finalDen };
      continue;
    }

    const rounded = roundHalfUp(finalNum, finalDen);
    baselineNonPayerSum += rounded;
    const wasRoundedDown = finalNum > BigInt(rounded) * finalDen;
    if (wasRoundedDown) {
      roundUpEligibleMemberIds.push(memberId);
      roundedOffs.push({
        memberId,
        num: finalNum - BigInt(rounded) * finalDen,
        den: finalDen,
        order: roundedOffs.length,
      });
    }
    const finalAmount =
      wasRoundedDown && roundUpSet.has(memberId)
        ? ceilDiv(finalNum, finalDen)
        : rounded;
    memberTotals[memberId] = finalAmount;
    nonPayerSum += finalAmount;
  }

  if (hasPayerInRoom && payerMemberId !== null) {
    memberTotals[payerMemberId] = normalizeZero(total - nonPayerSum);
  }

  let shortfall = 0;
  const roundUpFillMemberIds: string[] = [];
  if (payerFinal !== null) {
    const payerPays = BigInt(total - baselineNonPayerSum);
    const shortNum = payerPays * payerFinal.den - payerFinal.num;
    if (shortNum > ZERO) {
      shortfall = roundToTwoDecimals(shortNum, payerFinal.den);
      const needed = Number((shortNum + payerFinal.den - ONE) / payerFinal.den);
      const ordered = [...roundedOffs].sort((a, b) => {
        const diff = a.num * b.den - b.num * a.den;
        if (diff !== ZERO) {
          return diff > ZERO ? -1 : 1;
        }
        return a.order - b.order;
      });
      for (const entry of ordered.slice(0, needed)) {
        roundUpFillMemberIds.push(entry.memberId);
      }
    }
  }

  return {
    subtotal,
    serviceFee,
    total,
    memberTotals,
    memberRawTotals,
    roundUpEligibleMemberIds,
    shortfall,
    roundUpFillMemberIds,
    items: calculatedItems,
  };
}
