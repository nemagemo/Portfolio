import { OMF_OPEN_DATA, OMF_LAST_UPDATED } from '../CSV/OMFopen';
import { OMF_CLOSED_DATA } from '../CSV/OMFclosed';
import { TRANSACTIONS_DATA } from '../CSV/Transactions';
import { DIVIDENDS_DATA } from '../CSV/Dividends';
import { PPK_DATA, PPK_LAST_UPDATED } from '../CSV/PPK';
import { IKE_DATA, IKE_LAST_UPDATED } from '../CSV/IKE';
import { KRYPTO_DATA, KRYPTO_LAST_UPDATED } from '../CSV/Krypto';
import { CASH_DATA, CASH_LAST_UPDATED } from '../CSV/Cash';
import { TURTLES_HISTORY_DATA, TURTLES_HISTORY_LAST_UPDATED } from '../CSV/TurtlesHistory';
import { FALLBACK_PRICES } from '../constants/fallbackPrices';
import { CPI_DATA } from '../constants/inflation';
import { SP500_BACKUP, WIG20_BACKUP } from '../constants/benchmarks';
import { parseCSV, parseCurrency } from './parser';
import {
  BenchmarkData,
  CashDataRow,
  CryptoDataRow,
  DividendDataRow,
  GlobalHistoryRow,
  IKEDataRow,
  OMFDataRow,
  PPKDataRow,
} from '../types';

export interface ExportPortfolioParams {
  pricingMode: 'Offline' | 'Online';
  onlinePrices: Record<string, number> | null;
  historyPrices: Record<string, number> | null;
  benchmarks: BenchmarkData | null;
}

const splitCSVLine = (line: string): string[] =>
  line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map((cell) => cell.replace(/^"|"$/g, '').trim());

const parseNumber = (val: string): number => {
  if (!val) return 0;
  const clean = val.replace(/[^0-9.,-]/g, '').replace(/,/g, '.');
  const num = parseFloat(clean);
  return isNaN(num) ? 0 : num;
};

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

interface DetailedOMFRow {
  status: string;
  portfolio: string;
  assetType: string;
  symbol: string;
  isin: string | null;
  sectorOrTurtleEmperor: string | null;
  investmentPeriodDays: number;
  lastPurchaseDate: string;
  quantity: number;
  snapshotCurrentValuePLN: number;
  liveCurrentValuePLN: number;
  purchaseValuePLN: number;
  snapshotProfitPLN: number;
  liveProfitPLN: number;
  liveRoiPercent: number;
  unitPriceUsedPLN: number | null;
  priceSource: 'Online' | 'Fallback' | 'CSV Snapshot' | 'Derived From Dividends';
  change24hPercent: number | null;
  isVirtualTurtleCash: boolean;
}

const parseDetailedOMFRows = (
  csvText: string,
  onlinePrices: Record<string, number> | null,
  historyPrices: Record<string, number> | null,
  dividends: DividendDataRow[],
  isOpenTable: boolean
): DetailedOMFRow[] => {
  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  const rawRows = lines.slice(1).filter((l) => l.trim().length > 0).map(splitCSVLine);

  // Collect per-emperor symbols so virtual Żółwie cash rows can be traced transparently
  const emperorSymbols = new Map<string, Set<string>>();
  if (isOpenTable) {
    const closedLines = OMF_CLOSED_DATA.trim().split(/\r?\n/).slice(1).filter((l) => l.trim().length > 0).map(splitCSVLine);
    [...rawRows, ...closedLines].forEach((cols) => {
      const portfolio = cols[1] || '';
      const assetType = cols[2] || '';
      const symbol = (cols[3] || '').toUpperCase();
      const emperor = (cols[5] || '').trim().toLowerCase();
      if (portfolio === 'Żółwie' && emperor && assetType !== 'Gotówka' && symbol) {
        if (!emperorSymbols.has(emperor)) emperorSymbols.set(emperor, new Set());
        emperorSymbols.get(emperor)!.add(symbol);
      }
    });
  }

  return rawRows.map((cols) => {
    const status = cols[0] || '';
    const portfolio = cols[1] || '';
    const assetType = cols[2] || '';
    const rawSymbol = cols[3] || '';
    const isin = cols[4] ? cols[4] : null;
    const sector = cols[5] ? cols[5] : null;
    const period = parseNumber(cols[6] || '0');
    const lastPurchaseDate = cols[7] || '';
    const quantity = parseNumber(cols[8] || '0');
    const snapshotCurrentValue = parseCurrency(cols[9] || '0');
    const purchaseValue = parseCurrency(cols[10] || '0');
    const snapshotProfit = parseCurrency(cols[11] || '0');

    const isVirtualTurtleCash = isOpenTable && portfolio === 'Żółwie' && rawSymbol === 'PLN';
    const displaySymbol = isVirtualTurtleCash ? 'PLN-Żółwie' : rawSymbol;

    if (isVirtualTurtleCash) {
      const emperorKey = (sector || '').trim().toLowerCase();
      const syms = emperorSymbols.get(emperorKey) || new Set<string>();
      const turtleDivSum = round2(
        dividends
          .filter((d) => (d.portfolio === 'Żółwie' || d.portfolio === 'IKE') && d.symbol && syms.has(d.symbol.toUpperCase()))
          .reduce((sum, d) => sum + d.value, 0)
      );

      return {
        status,
        portfolio,
        assetType,
        symbol: displaySymbol,
        isin,
        sectorOrTurtleEmperor: sector,
        investmentPeriodDays: period,
        lastPurchaseDate,
        quantity,
        snapshotCurrentValuePLN: snapshotCurrentValue,
        liveCurrentValuePLN: turtleDivSum,
        purchaseValuePLN: turtleDivSum,
        snapshotProfitPLN: snapshotProfit,
        liveProfitPLN: 0,
        liveRoiPercent: 0,
        unitPriceUsedPLN: 1,
        priceSource: 'Derived From Dividends',
        change24hPercent: null,
        isVirtualTurtleCash: true,
      };
    }

    let symbolKey = rawSymbol.toUpperCase();
    if (symbolKey === 'PLN-IKE' || symbolKey === 'PLN-ŻÓŁWIE') {
      symbolKey = 'PLN';
    }

    let liveCurrentValue = snapshotCurrentValue;
    let unitPriceUsed: number | null = quantity > 0 ? round2(snapshotCurrentValue / quantity) : null;
    let priceSource: DetailedOMFRow['priceSource'] = 'CSV Snapshot';
    let change24hPercent: number | null = null;

    if (isOpenTable && (status === 'Otwarta' || status === 'Gotówka')) {
      const onlinePrice = onlinePrices && onlinePrices[symbolKey] > 0 ? onlinePrices[symbolKey] : undefined;
      if (onlinePrice !== undefined) {
        priceSource = 'Online';
        unitPriceUsed = onlinePrice;
        if (quantity > 0) {
          liveCurrentValue = round2(quantity * onlinePrice);
        } else if (assetType === 'Gotówka' || symbolKey === 'PLN') {
          liveCurrentValue = purchaseValue;
        } else {
          liveCurrentValue = onlinePrice;
        }
        const prevPrice = historyPrices?.[symbolKey];
        if (prevPrice && prevPrice > 0) {
          change24hPercent = round2(((onlinePrice - prevPrice) / prevPrice) * 100);
        }
      } else if (FALLBACK_PRICES[symbolKey] !== undefined && assetType !== 'Gotówka' && quantity > 0) {
        unitPriceUsed = FALLBACK_PRICES[symbolKey];
        priceSource = Math.abs(quantity * FALLBACK_PRICES[symbolKey] - snapshotCurrentValue) <= 0.5 ? 'Fallback' : 'CSV Snapshot';
      }
    }

    const liveProfit = round2(liveCurrentValue - purchaseValue);
    const liveRoi = purchaseValue > 0 ? round2((liveProfit / purchaseValue) * 100) : 0;

    return {
      status,
      portfolio,
      assetType,
      symbol: displaySymbol,
      isin,
      sectorOrTurtleEmperor: sector,
      investmentPeriodDays: period,
      lastPurchaseDate,
      quantity,
      snapshotCurrentValuePLN: snapshotCurrentValue,
      liveCurrentValuePLN: liveCurrentValue,
      purchaseValuePLN: purchaseValue,
      snapshotProfitPLN: snapshotProfit,
      liveProfitPLN: liveProfit,
      liveRoiPercent: liveRoi,
      unitPriceUsedPLN: unitPriceUsed,
      priceSource,
      change24hPercent,
      isVirtualTurtleCash: false,
    };
  });
};

const parseAllTransactions = () => {
  const lines = TRANSACTIONS_DATA.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  return lines
    .slice(1)
    .filter((l) => l.trim().length > 0)
    .map((line, index) => {
      const cols = splitCSVLine(line);
      return {
        sequenceIndex: index + 1,
        date: cols[0] || '',
        portfolio: cols[1] || '',
        transactionType: cols[2] || '',
        symbol: (cols[3] || '').toUpperCase(),
        quantity: parseNumber(cols[4] || '0'),
        costPLN: parseCurrency(cols[5] || '0'),
        currency: cols[6] || 'PLN',
        detailsOrTurtleEmperor: cols[7] || null,
      };
    });
};

const buildMergedGlobalTimeline = (
  ppkRows: PPKDataRow[],
  cryptoRows: CryptoDataRow[],
  ikeRows: IKEDataRow[],
  turtlesRows: CryptoDataRow[],
  cashRows: CashDataRow[],
  openPositions: DetailedOMFRow[],
  closedPositions: DetailedOMFRow[],
  dividends: DividendDataRow[],
  benchmarks: BenchmarkData
): GlobalHistoryRow[] => {
  const getMonthFirstDay = (dateStr: string) => (dateStr && dateStr.length >= 7 ? `${dateStr.substring(0, 7)}-01` : dateStr);

  const createMap = (arr: any[]) => {
    const map = new Map<string, { inv: number; profit: number }>();
    arr.forEach((r) => {
      if (r && r.date) {
        map.set(getMonthFirstDay(r.date), {
          inv: r.investment ?? r.totalValue - r.profit,
          profit: r.profit,
        });
      }
    });
    return map;
  };

  const ppkMap = createMap(ppkRows);
  const cryptoMap = createMap(cryptoRows);
  const ikeMap = createMap(ikeRows);
  const turtleMap = createMap(turtlesRows);
  const cashMap = new Map<string, number>();
  cashRows.forEach((r) => {
    if (r && r.date) cashMap.set(getMonthFirstDay(r.date), r.value);
  });

  const uniqueDates = Array.from(
    new Set([...ppkMap.keys(), ...cryptoMap.keys(), ...ikeMap.keys(), ...cashMap.keys(), ...turtleMap.keys()])
  ).sort((a, b) => new Date(a).getTime() - new Date(b).getTime());

  const hasLivePrices = openPositions.some((a) => a.priceSource === 'Online');
  if (hasLivePrices && uniqueDates.length > 0) {
    const closedProfits = { IKE: 0, CRYPTO: 0, TURTLE: 0 };
    closedPositions.forEach((a) => {
      const p = a.portfolio.toUpperCase();
      if (p.includes('IKE')) closedProfits.IKE += a.liveProfitPLN;
      if (p.includes('KRYPTO')) closedProfits.CRYPTO += a.liveProfitPLN;
      if (p.includes('ŻÓŁWIE')) closedProfits.TURTLE += a.liveProfitPLN;
    });

    const liveTotals = {
      PPK: { inv: 0, val: 0 },
      CRYPTO: { inv: 0, val: 0 },
      IKE: { inv: 0, val: 0 },
      TURTLE: { inv: 0, val: 0 },
      CASH: { inv: 0, val: 0 },
    };

    openPositions.forEach((a) => {
      const p = a.portfolio.toUpperCase();
      let target = liveTotals.CASH;
      if (p === 'PPK') target = liveTotals.PPK;
      else if (p.includes('KRYPTO')) target = liveTotals.CRYPTO;
      else if (p.includes('IKE')) target = liveTotals.IKE;
      else if (p.includes('ŻÓŁWIE')) {
        if (a.assetType === 'Gotówka') return;
        target = liveTotals.TURTLE;
      }
      target.inv += a.purchaseValuePLN;
      target.val += a.liveCurrentValuePLN;
    });

    const divsIKE = dividends.filter((d) => d.portfolio === 'IKE' && d.isCounted).reduce((s, d) => s + d.value, 0);
    const divsTurtle = dividends.filter((d) => d.portfolio === 'Żółwie' && d.isCounted).reduce((s, d) => s + d.value, 0);

    const lastDate = uniqueDates[uniqueDates.length - 1];
    if (liveTotals.PPK.val > 0) {
      ppkMap.set(lastDate, { inv: liveTotals.PPK.inv, profit: liveTotals.PPK.val - liveTotals.PPK.inv });
    }
    if (liveTotals.CRYPTO.val > 0) {
      const netInv = liveTotals.CRYPTO.inv - closedProfits.CRYPTO;
      cryptoMap.set(lastDate, { inv: netInv, profit: liveTotals.CRYPTO.val - netInv });
    }
    if (liveTotals.IKE.val > 0) {
      const netInv = liveTotals.IKE.inv - closedProfits.IKE - divsIKE;
      ikeMap.set(lastDate, { inv: netInv, profit: liveTotals.IKE.val - netInv });
    }
    if (liveTotals.TURTLE.val > 0) {
      const netInv = liveTotals.TURTLE.inv - closedProfits.TURTLE - divsTurtle;
      turtleMap.set(lastDate, { inv: netInv, profit: liveTotals.TURTLE.val - netInv });
    }
    if (liveTotals.CASH.val > 0) {
      cashMap.set(lastDate, liveTotals.CASH.val);
    }
  }

  let lastPPK = { inv: 0, profit: 0 };
  let lastCrypto = { inv: 0, profit: 0 };
  let lastIKE = { inv: 0, profit: 0 };
  let lastTurtle = { inv: 0, profit: 0 };
  let lastCash = 0;

  let twrProduct = 1;
  let prevTwrVal = 0;
  let prevTwrInv = 0;
  let currentRealValue = 0;
  let lastTotalValueForReal = 0;

  const findPrice = (map: Record<string, number>, targetDateStr: string): number | undefined => {
    if (map[targetDateStr]) return map[targetDateStr];
    const target = new Date(targetDateStr);
    for (let i = 1; i <= 5; i++) {
      const d = new Date(target);
      d.setDate(d.getDate() - i);
      const k = d.toISOString().split('T')[0];
      if (map[k]) return map[k];
    }
    return undefined;
  };

  const findLatestInMonth = (map: Record<string, number>, year: number, monthIdx: number): number | undefined => {
    const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
    for (let d = daysInMonth; d >= 1; d--) {
      const key = `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (map[key]) return map[key];
    }
    return undefined;
  };

  const sp500Base = findPrice(benchmarks.sp500, '2023-03-31');
  const wig20Base = findPrice(benchmarks.wig20, '2023-03-31');

  return uniqueDates.map((date, index) => {
    if (ppkMap.has(date)) lastPPK = ppkMap.get(date)!;
    if (cryptoMap.has(date)) lastCrypto = cryptoMap.get(date)!;
    if (ikeMap.has(date)) lastIKE = ikeMap.get(date)!;
    if (turtleMap.has(date)) lastTurtle = turtleMap.get(date)!;
    if (cashMap.has(date)) lastCash = cashMap.get(date)!;

    const totalInvestment = round2(lastPPK.inv + lastCrypto.inv + lastIKE.inv + lastCash + lastTurtle.inv);
    const totalProfit = round2(lastPPK.profit + lastCrypto.profit + lastIKE.profit + lastTurtle.profit);
    const totalValue = round2(totalInvestment + totalProfit);

    const invNoPPK = round2(lastCrypto.inv + lastIKE.inv + lastCash + lastTurtle.inv);
    const profitNoPPK = round2(lastCrypto.profit + lastIKE.profit + lastTurtle.profit);
    const valNoPPK = round2(invNoPPK + profitNoPPK);

    const currCrypto = cryptoMap.get(date) || lastCrypto;
    const currIKE = ikeMap.get(date) || lastIKE;
    const currTwrInv = currCrypto.inv + currIKE.inv;
    const currTwrProfit = currCrypto.profit + currIKE.profit;
    const currTwrVal = currTwrInv + currTwrProfit;

    if (index > 0) {
      const flow = currTwrInv - prevTwrInv;
      const denom = prevTwrVal + flow;
      if (denom !== 0) {
        const gain = currTwrVal - prevTwrVal - flow;
        twrProduct *= 1 + gain / denom;
      }
    } else if (currTwrInv > 0) {
      twrProduct *= 1 + currTwrProfit / currTwrInv;
    }
    prevTwrVal = currTwrVal;
    prevTwrInv = currTwrInv;

    const inflationRate = CPI_DATA[date] || 0;
    if (index === 0) {
      currentRealValue = totalValue;
    } else {
      const nominalChange = totalValue - lastTotalValueForReal;
      currentRealValue = (currentRealValue + nominalChange) / (1 + inflationRate);
    }
    lastTotalValueForReal = totalValue;

    const rowDateObj = new Date(date);
    const endOfMonth = new Date(rowDateObj.getFullYear(), rowDateObj.getMonth() + 1, 0);
    const benchmarkDateKey = endOfMonth.toISOString().split('T')[0];

    let sp500Ret: number | undefined;
    let wig20Ret: number | undefined;
    if (sp500Base && wig20Base) {
      const sp500Val = findPrice(benchmarks.sp500, benchmarkDateKey) ?? findLatestInMonth(benchmarks.sp500, endOfMonth.getFullYear(), endOfMonth.getMonth());
      const wig20Val = findPrice(benchmarks.wig20, benchmarkDateKey) ?? findLatestInMonth(benchmarks.wig20, endOfMonth.getFullYear(), endOfMonth.getMonth());
      if (sp500Val) sp500Ret = round2(((sp500Val - sp500Base) / sp500Base) * 100);
      if (wig20Val) wig20Ret = round2(((wig20Val - wig20Base) / wig20Base) * 100);
    }

    const ppkVal = lastPPK.inv + lastPPK.profit;
    const cryptoVal = lastCrypto.inv + lastCrypto.profit;
    const ikeVal = lastIKE.inv + lastIKE.profit;
    const turtleVal = lastTurtle.inv + lastTurtle.profit;
    const sumVal = ppkVal + cryptoVal + ikeVal + lastCash + turtleVal;

    return {
      date,
      investment: totalInvestment,
      profit: totalProfit,
      totalValue,
      realTotalValue: round2(currentRealValue),
      roi: totalInvestment > 0 ? round2((totalProfit / totalInvestment) * 100) : 0,
      cumulativeTwr: round2((twrProduct - 1) * 100),
      ppkShare: sumVal > 0 ? Number((ppkVal / sumVal).toFixed(4)) : 0,
      cryptoShare: sumVal > 0 ? Number((cryptoVal / sumVal).toFixed(4)) : 0,
      ikeShare: sumVal > 0 ? Number((ikeVal / sumVal).toFixed(4)) : 0,
      turtleShare: sumVal > 0 ? Number((turtleVal / sumVal).toFixed(4)) : 0,
      investmentNoPPK: invNoPPK,
      profitNoPPK: profitNoPPK,
      totalValueNoPPK: valNoPPK,
      sp500Return: sp500Ret,
      wig20Return: wig20Ret,
    };
  });
};

export const buildFullPortfolioExport = ({
  pricingMode,
  onlinePrices,
  historyPrices,
  benchmarks,
}: ExportPortfolioParams) => {
  const effectiveBenchmarks: BenchmarkData = benchmarks || {
    sp500: SP500_BACKUP,
    wig20: WIG20_BACKUP,
  };

  const dividends = parseCSV(DIVIDENDS_DATA, 'DIVIDENDS', 'Offline').data as DividendDataRow[];
  const ppkRows = parseCSV(PPK_DATA, 'PPK', 'Offline').data as PPKDataRow[];
  const ikeRows = parseCSV(IKE_DATA, 'IKE', 'Offline').data as IKEDataRow[];
  const cryptoRows = parseCSV(KRYPTO_DATA, 'CRYPTO', 'Offline').data as CryptoDataRow[];
  const cashRows = parseCSV(CASH_DATA, 'CASH', 'Offline').data as CashDataRow[];
  const turtlesHistoryRows = parseCSV(TURTLES_HISTORY_DATA, 'TURTLES_HISTORY', 'Offline').data as CryptoDataRow[];

  const openPositions = parseDetailedOMFRows(OMF_OPEN_DATA, onlinePrices, historyPrices, dividends, true);
  const closedPositions = parseDetailedOMFRows(OMF_CLOSED_DATA, null, null, dividends, false);
  const transactions = parseAllTransactions();

  const globalTimeline = buildMergedGlobalTimeline(
    ppkRows,
    cryptoRows,
    ikeRows,
    turtlesHistoryRows,
    cashRows,
    openPositions,
    closedPositions,
    dividends,
    effectiveBenchmarks
  );

  // Portfolio-level mathematical reconciliations
  const openNonVirtual = openPositions.filter((a) => !a.isVirtualTurtleCash);

  const openIKE = openNonVirtual.filter((a) => a.portfolio === 'IKE');
  const closedIKE = closedPositions.filter((a) => a.portfolio === 'IKE');
  const openTurtlesAssets = openNonVirtual.filter((a) => a.portfolio === 'Żółwie');
  const closedTurtles = closedPositions.filter((a) => a.portfolio === 'Żółwie');
  const openCrypto = openNonVirtual.filter((a) => a.portfolio.toUpperCase().includes('KRYPTO'));
  const closedCrypto = closedPositions.filter((a) => a.portfolio.toUpperCase().includes('KRYPTO'));
  const openPPK = openNonVirtual.filter((a) => a.portfolio === 'PPK');
  const openCash = openNonVirtual.filter((a) => a.portfolio === 'Gotówka');

  const ikePurePurchase = round2(openIKE.reduce((s, a) => s + a.purchaseValuePLN, 0));
  const ikePureCurrent = round2(openIKE.reduce((s, a) => s + a.liveCurrentValuePLN, 0));
  const ikeClosedProfit = round2(closedIKE.reduce((s, a) => s + a.liveProfitPLN, 0));

  const countedDivsPureIKE = round2(dividends.filter((d) => d.portfolio === 'IKE' && d.isCounted).reduce((s, d) => s + d.value, 0));
  const countedDivsTurtles = round2(dividends.filter((d) => d.portfolio === 'Żółwie' && d.isCounted).reduce((s, d) => s + d.value, 0));
  const countedDivsAllIKE = round2(countedDivsPureIKE + countedDivsTurtles);
  const historicalDivsIKE = round2(dividends.filter((d) => (d.portfolio === 'IKE' || d.portfolio === 'Żółwie') && !d.isCounted).reduce((s, d) => s + d.value, 0));

  // Notice: all cash from Żółwie dividends physically sits in PLN-IKE (portfolio === 'IKE'),
  // which is why IKE pure net invested = openIKEPurchase - ikeClosedProfit - (countedDivsPureIKE + countedDivsTurtles)
  const calculatedPureIKENetInvested = round2(ikePurePurchase - ikeClosedProfit - countedDivsAllIKE);
  const lastIkeHistoryRow = ikeRows[ikeRows.length - 1];

  const turtlesStocksPurchase = round2(openTurtlesAssets.reduce((s, a) => s + a.purchaseValuePLN, 0));
  const turtlesStocksCurrent = round2(openTurtlesAssets.reduce((s, a) => s + a.liveCurrentValuePLN, 0));
  const turtlesClosedProfit = round2(closedTurtles.reduce((s, a) => s + a.liveProfitPLN, 0));
  const lastTurtleHistoryRow = turtlesHistoryRows[turtlesHistoryRows.length - 1];

  const cryptoPurchase = round2(openCrypto.reduce((s, a) => s + a.purchaseValuePLN, 0));
  const cryptoCurrent = round2(openCrypto.reduce((s, a) => s + a.liveCurrentValuePLN, 0));
  const cryptoClosedProfit = round2(closedCrypto.reduce((s, a) => s + a.liveProfitPLN, 0));
  const calculatedCryptoNetInvested = round2(cryptoPurchase - cryptoClosedProfit);
  const lastCryptoHistoryRow = cryptoRows[cryptoRows.length - 1];

  const ppkCurrent = round2(openPPK.reduce((s, a) => s + a.liveCurrentValuePLN, 0));
  const ppkEmployee = round2(openPPK.reduce((s, a) => s + a.purchaseValuePLN, 0));
  const lastPpkRow = ppkRows[ppkRows.length - 1];
  const ppkEmployer = lastPpkRow ? lastPpkRow.employerContribution : 0;
  const ppkState = lastPpkRow ? lastPpkRow.stateContribution : 0;
  const ppkFundProfit = round2(ppkCurrent - (ppkEmployee + ppkEmployer + ppkState));
  const ppkTotalProfit = round2(ppkCurrent - ppkEmployee);
  const ppkTax = round2(-(ppkEmployer * 0.12));
  const ppkRoi = ppkEmployee > 0 ? round2((ppkTotalProfit / ppkEmployee) * 100) : 0;
  const ppkExitRoi = ppkEmployee > 0 ? round2((((ppkFundProfit * 0.81) + (ppkEmployer * 0.7)) / ppkEmployee) * 100) : 0;
  const ppkExitValue = round2(ppkCurrent - Math.abs(ppkTax) - 0.3 * ppkEmployer - ppkState - 0.19 * ppkFundProfit);

  const cashCurrent = round2(openCash.reduce((s, a) => s + a.liveCurrentValuePLN, 0));
  const cashPurchase = round2(openCash.reduce((s, a) => s + a.purchaseValuePLN, 0));

  const omfTotalCurrent = round2(ppkCurrent + ikePureCurrent + turtlesStocksCurrent + cryptoCurrent + cashCurrent);
  const omfTotalNetInvested = round2(
    ppkEmployee +
      calculatedPureIKENetInvested +
      (turtlesStocksPurchase - turtlesClosedProfit) +
      (cryptoPurchase - cryptoClosedProfit) +
      cashPurchase
  );
  const omfTotalProfit = round2(omfTotalCurrent - omfTotalNetInvested);

  const totalIkeDividendsForTax = round2(
    dividends.filter((d) => d.portfolio === 'IKE' || d.portfolio === 'Żółwie').reduce((s, d) => s + d.value, 0)
  );
  const ikeClosedTaxSaved = round2((ikeClosedProfit + turtlesClosedProfit) > 0 ? (ikeClosedProfit + turtlesClosedProfit) * 0.19 : 0);
  const ikeDividendTaxSaved = round2(totalIkeDividendsForTax * 0.19);
  const ikeCombinedCurrent = round2(ikePureCurrent + turtlesStocksCurrent);
  const ikeCombinedNetInvested = round2(calculatedPureIKENetInvested + turtlesStocksPurchase);
  const ikeCombinedProfit = round2(ikeCombinedCurrent - ikeCombinedNetInvested);
  const ikeUnrealizedTaxSaved = round2(ikeCombinedProfit > 0 ? ikeCombinedProfit * 0.19 : 0);

  // Emperor-level breakdown for Żółwie
  const emperorNames = Array.from(
    new Set(
      [...openTurtlesAssets, ...closedTurtles]
        .map((r) => r.sectorOrTurtleEmperor)
        .filter((v): v is string => Boolean(v && v.trim()))
    )
  );
  const turtleEmperors = emperorNames.map((name) => {
    const myOpen = openTurtlesAssets.filter((a) => a.sectorOrTurtleEmperor?.toLowerCase() === name.toLowerCase());
    const myClosed = closedTurtles.filter((a) => a.sectorOrTurtleEmperor?.toLowerCase() === name.toLowerCase());
    const myVirtualCash = openPositions.filter(
      (a) => a.isVirtualTurtleCash && a.sectorOrTurtleEmperor?.toLowerCase() === name.toLowerCase()
    );
    const mySymbols = new Set([...myOpen, ...myClosed].map((a) => a.symbol.toUpperCase()));
    const myDivs = dividends.filter(
      (d) => (d.portfolio === 'Żółwie' || d.portfolio === 'IKE') && d.symbol && mySymbols.has(d.symbol.toUpperCase())
    );
    const myDivSum = round2(myDivs.reduce((s, d) => s + d.value, 0));
    const myOpenPurchase = round2(myOpen.reduce((s, a) => s + a.purchaseValuePLN, 0));
    const myOpenCurrent = round2(myOpen.reduce((s, a) => s + a.liveCurrentValuePLN, 0));
    const myClosedPurchase = round2(myClosed.reduce((s, a) => s + a.purchaseValuePLN, 0));
    const myClosedProfit = round2(myClosed.reduce((s, a) => s + a.liveProfitPLN, 0));
    const initialCapital = round2(myOpenPurchase + myClosedPurchase);
    const totalProfit = round2((myOpenCurrent - myOpenPurchase) + myClosedProfit + myDivSum);
    return {
      emperor: name,
      activeSymbols: myOpen.map((a) => a.symbol),
      closedSymbols: myClosed.map((a) => a.symbol),
      initialCapitalPLN: initialCapital,
      openPositionsCurrentValuePLN: myOpenCurrent,
      virtualDividendCashPLN: round2(myVirtualCash.reduce((s, a) => s + a.liveCurrentValuePLN, 0)),
      dividendsReceivedPLN: myDivSum,
      closedProfitPLN: myClosedProfit,
      totalProfitPLN: totalProfit,
      totalCurrentValuePLN: round2(initialCapital + totalProfit),
      roiPercent: initialCapital > 0 ? round2((totalProfit / initialCapital) * 100) : 0,
    };
  });

  return {
    schema: {
      format: 'OldManFund.FinancialArchive',
      version: '1.0.0',
      exportedAt: new Date().toISOString(),
      baseCurrency: 'PLN',
      description:
        'Kompletny, samoopisujący się eksport finansowy i transakcyjny aplikacji Old Man Fund. Zawiera surowe zdarzenia (transakcje, dywidendy, pozycje otwarte i zamknięte), szeregi miesięczne, dane referencyjne (ceny, inflacja CPI, benchmarki) oraz pełne reguły księgowe i formuły pozwalające dowolnej aplikacji w pełni odtworzyć stan, historię i zyski portfela.',
    },
    metadata: {
      pricingModeAtExport: pricingMode,
      lastUpdatedDates: {
        omfOpen: OMF_LAST_UPDATED,
        ppk: PPK_LAST_UPDATED,
        ike: IKE_LAST_UPDATED,
        crypto: KRYPTO_LAST_UPDATED,
        cash: CASH_LAST_UPDATED,
        turtlesHistory: TURTLES_HISTORY_LAST_UPDATED,
      },
      recordCounts: {
        openPositions: openPositions.length,
        closedPositions: closedPositions.length,
        transactions: transactions.length,
        dividends: dividends.length,
        ppkMonths: ppkRows.length,
        ikeMonths: ikeRows.length,
        turtlesMonths: turtlesHistoryRows.length,
        cryptoMonths: cryptoRows.length,
        cashMonths: cashRows.length,
        mergedTimelineMonths: globalTimeline.length,
      },
    },
    methodologyAndFormulas: {
      portfolioHierarchy: {
        OMF: 'Główny portfel zagregowany = PPK + IKE (czyste) + Żółwie (sub-portfel na koncie IKE) + Krypto + Gotówka zewnętrzna.',
        PPK: 'Pracowniczy Plan Kapitałowy — długoterminowy program emerytalny z dopłatami pracodawcy i państwa.',
        IKE_COMBINED: 'Łączny widok konta maklerskiego IKE = IKE (czyste) + Żółwie (akcje/ETF).',
        TURTLES: 'Sub-portfel eksperymentalny w ramach konta IKE. Każda pozycja ma przypisanego "Cesarza" w polu sectorOrTurtleEmperor. Gotówka dywidendowa Żółwi wpływa fizycznie na wspólne konto gotówkowe PLN-IKE.',
        CRYPTO: 'Portfel kryptowalutowy (pozycje otwarte oraz zrealizowany wynik ze sprzedaży/stablecoinów w closedPositions).',
        CASH: 'Zewnętrzna rezerwa gotówkowa poza kontem IKE.',
      },
      accountingRules: {
        snowballNetInvestedCapital: {
          summary: 'Zainwestowany kapitał zewnętrzny (Wkład własny) uwzględnia reinwestycję zysków zamkniętych oraz dywidend (Efekt Kuli Śnieżnej), dzięki czemu reinwestycja nie zawyża sztucznie wpłat z zewnątrz.',
          formula: 'Wkład_netto = Suma(Wartość_zakupu_otwartych + Gotówka) - Suma(Zysk_zamkniętych) - Suma(Dywidendy_Aktywne)',
          notes: [
            'Dywidendy o statusie "Aktywna" (isCounted=true) obniżają Wkład_netto, ponieważ powiększyły gotówkę PLN-IKE lub wartość zakupionych aktywów bez dopływu nowego kapitału z zewnątrz.',
            'Dywidendy o statusie "Historyczna" (isCounted=false) mają charakter wyłącznie wizualny/historyczny i nie są odejmowane w formule kuli śnieżnej.',
            'Gotówka PLN-IKE nigdy nie jest ujemna — jeśli zakup przekracza saldo PLN-IKE, brakująca kwota jest księgowana jako automatyczna dopłata kapitału zewnętrznego.',
            'Wiersze gotówkowe PLN-Żółwie (isVirtualTurtleCash=true) służą wyłącznie do prezentacji podziału dywidend na poszczególnych Cesarzy w widoku Żółwi. Nie należy ich sumować razem z PLN-IKE przy liczeniu sumy OMF/IKE, aby uniknąć podwójnego liczenia gotówki.',
          ],
        },
        ppkRules: {
          employeeContributionSource: 'Kolumna purchaseValuePLN w pozycji PPK w openPositions odpowiada skumulowanym wpłatom pracownika.',
          fundProfitFormula: 'Zysk_Funduszu = Wartość_obecna - (Pracownik + Pracodawca + Państwo)',
          totalProfitFormula: 'Całkowity_Zysk = Zysk_Funduszu + Pracodawca + Państwo = Wartość_obecna - Pracownik',
          incomeTaxCostFormula: 'Podatek_dochodowy = -0.12 * Pracodawca (12% PIT od wpłat pracodawcy traktowane jako koszt)',
          roiFormula: 'ROI = (Całkowity_Zysk / Pracownik) * 100',
          exitRoiFormula: 'Exit_ROI = (((Zysk_Funduszu * 0.81) + (Pracodawca * 0.70)) / Pracownik) * 100',
          exitValueFormula: 'Wartość_przy_wypłacie = Wartość_obecna - |Podatek| - (0.30 * Pracodawca) - Państwo - (0.19 * Zysk_Funduszu)',
        },
        ikeTaxShieldRules: {
          realizedTaxSaved: '19% podatku Belki zaoszczędzone od dodatniego zysku z zamkniętych pozycji IKE/Żółwie oraz od wszystkich dywidend IKE/Żółwie.',
          unrealizedTaxSaved: '19% od bieżącego dodatniego zysku niezrealizowanego na koncie IKE.',
        },
        timeSeriesMetrics: {
          twrChainLinking: 'r_t = (V_t - V_{t-1} - Flow_t) / (V_{t-1} + Flow_t), gdzie Flow_t = Wkład_t - Wkład_{t-1}; skumulowany TWR = (Π(1 + r_t) - 1) * 100.',
          realValueCpiChainLinking: 'RealValue_t = (RealValue_{t-1} + (TotalValue_t - TotalValue_{t-1})) / (1 + CPI_t), gdzie CPI_t to miesięczna stopa inflacji z referenceData.cpiInflationMonthlyRates.',
          assetValuationPriority: '1. Online prices (Google Sheets) > 2. fallbackPricesPLN > 3. CSV Snapshot.',
          monthlyHistorySeparation: 'monthlyHistory.ikePure zawiera wyłącznie czyste IKE (bez Żółwi), natomiast monthlyHistory.turtles zawiera historię Żółwi. Aplikacja łączy je dynamicznie dla pełnego widoku IKE.',
        },
      },
    },
    reconciliationAndSummary: {
      omfAggregated: {
        currentMarketValuePLN: omfTotalCurrent,
        netInvestedCapitalPLN: omfTotalNetInvested,
        totalProfitPLN: omfTotalProfit,
        roiPercent: omfTotalNetInvested > 0 ? round2((omfTotalProfit / omfTotalNetInvested) * 100) : 0,
      },
      portfolios: {
        PPK: {
          currentMarketValuePLN: ppkCurrent,
          employeeContributionPLN: ppkEmployee,
          employerContributionPLN: ppkEmployer,
          stateContributionPLN: ppkState,
          fundProfitPLN: ppkFundProfit,
          totalProfitPLN: ppkTotalProfit,
          taxCost12PctPLN: ppkTax,
          roiPercent: ppkRoi,
          exitRoiPercent: ppkExitRoi,
          estimatedNetExitValuePLN: ppkExitValue,
        },
        IKE_PURE: {
          grossOpenPurchaseAndCashPLN: ikePurePurchase,
          closedRealizedProfitOffsetPLN: ikeClosedProfit,
          countedDividendsOffsetPLN_IncludingTurtlesLandingInPLN_IKE: countedDivsAllIKE,
          countedDividendsPureIKEOnlyPLN: countedDivsPureIKE,
          countedDividendsTurtlesOnlyPLN: countedDivsTurtles,
          historicalVisualOnlyDividendsPLN: historicalDivsIKE,
          calculatedNetInvestedCapitalPLN: calculatedPureIKENetInvested,
          lastRecordedHistoryInvestedPLN: lastIkeHistoryRow?.investment ?? null,
          reconciliationDeltaPLN: lastIkeHistoryRow ? round2(calculatedPureIKENetInvested - lastIkeHistoryRow.investment) : 0,
          currentMarketValuePLN: ikePureCurrent,
          profitPLN: round2(ikePureCurrent - calculatedPureIKENetInvested),
          roiPercent: calculatedPureIKENetInvested > 0 ? round2(((ikePureCurrent - calculatedPureIKENetInvested) / calculatedPureIKENetInvested) * 100) : 0,
        },
        TURTLES: {
          grossOpenPurchasePLN: turtlesStocksPurchase,
          closedRealizedProfitPLN: turtlesClosedProfit,
          dividendsPLN: countedDivsTurtles,
          lastRecordedHistoryInvestedPLN: lastTurtleHistoryRow?.investment ?? null,
          currentMarketValueStocksPLN: turtlesStocksCurrent,
          profitVsHistoryInvestedPLN: lastTurtleHistoryRow
            ? round2(turtlesStocksCurrent - lastTurtleHistoryRow.investment)
            : round2(turtlesStocksCurrent - turtlesStocksPurchase),
          roiPercent: turtlesStocksPurchase > 0 ? round2(((turtlesStocksCurrent - turtlesStocksPurchase) / turtlesStocksPurchase) * 100) : 0,
          emperorsBreakdown: turtleEmperors,
        },
        IKE_COMBINED: {
          currentMarketValuePLN: ikeCombinedCurrent,
          netInvestedCapitalPLN: ikeCombinedNetInvested,
          profitPLN: ikeCombinedProfit,
          roiPercent: ikeCombinedNetInvested > 0 ? round2((ikeCombinedProfit / ikeCombinedNetInvested) * 100) : 0,
          realizedBelkaTaxSavedPLN: round2(ikeClosedTaxSaved + ikeDividendTaxSaved),
          unrealizedBelkaTaxSavedPLN: ikeUnrealizedTaxSaved,
        },
        CRYPTO: {
          grossOpenPurchasePLN: cryptoPurchase,
          closedRealizedProfitOffsetPLN: cryptoClosedProfit,
          calculatedNetInvestedCapitalPLN: calculatedCryptoNetInvested,
          lastRecordedHistoryInvestedPLN: lastCryptoHistoryRow?.investment ?? null,
          reconciliationDeltaPLN: lastCryptoHistoryRow ? round2(calculatedCryptoNetInvested - lastCryptoHistoryRow.investment) : 0,
          currentMarketValuePLN: cryptoCurrent,
          profitPLN: round2(cryptoCurrent - calculatedCryptoNetInvested),
          roiPercent: calculatedCryptoNetInvested > 0 ? round2(((cryptoCurrent - calculatedCryptoNetInvested) / calculatedCryptoNetInvested) * 100) : 0,
        },
        CASH_EXTERNAL: {
          currentValuePLN: cashCurrent,
          purchaseValuePLN: cashPurchase,
        },
      },
    },
    datasets: {
      transactions: {
        description: 'Chronologiczny rejestr transakcji kupna i sprzedaży z pliku CSV/Transactions.ts (dla wszystkich portfeli).',
        records: transactions,
      },
      dividends: {
        description: 'Wszystkie otrzymane dywidendy (Aktywna = wliczana do efektu kuli śnieżnej, Historyczna = tylko historycznie na wykresie).',
        records: dividends.map((d) => ({
          date: d.date,
          portfolio: d.portfolio,
          symbol: d.symbol,
          amountPLN: d.value,
          status: d.isCounted ? 'Aktywna' : 'Historyczna',
          isCountedInSnowball: d.isCounted,
        })),
      },
      openPositions: {
        description: 'Aktualnie otwarte pozycje (akcje, ETF, krypto, PPK, gotówka) z CSV/OMFopen.ts wraz z wyceną snapshot i live.',
        records: openPositions,
      },
      closedPositions: {
        description: 'Zamknięte pozycje historyczne z CSV/OMFclosed.ts (zrealizowane zyski/straty używane w formule kapitału netto).',
        records: closedPositions,
      },
      monthlyHistory: {
        ppk: ppkRows.map((r) => ({
          date: r.date,
          employeeContributionPLN: r.employeeContribution,
          employerContributionPLN: r.employerContribution,
          stateContributionPLN: r.stateContribution,
          fundProfitPLN: r.fundProfit,
          totalProfitPLN: r.profit,
          taxCostPLN: round2(r.tax),
          roiPercent: round2(r.roi),
          exitRoiPercent: round2(r.exitRoi),
          totalValuePLN: r.totalValue,
        })),
        ikePure: ikeRows.map((r) => ({
          date: r.date,
          netInvestedPLN: r.investment,
          profitPLN: r.profit,
          totalValuePLN: r.totalValue,
          roiPercent: r.roi,
          taxedComparableValuePLN: r.taxedTotalValue ? round2(r.taxedTotalValue) : null,
        })),
        turtles: turtlesHistoryRows.map((r) => ({
          date: r.date,
          investedPLN: r.investment,
          profitPLN: r.profit,
          totalValuePLN: r.totalValue,
          roiPercent: r.roi,
        })),
        crypto: cryptoRows.map((r) => ({
          date: r.date,
          netInvestedPLN: r.investment,
          profitPLN: r.profit,
          totalValuePLN: r.totalValue,
          roiPercent: r.roi,
        })),
        cash: cashRows.map((r) => ({
          date: r.date,
          valuePLN: r.value,
        })),
        globalMergedTimeline: globalTimeline,
      },
    },
    referenceData: {
      fallbackPricesPLN: FALLBACK_PRICES,
      onlinePricesPLN: onlinePrices || null,
      historyPrices24hAgoPLN: historyPrices || null,
      cpiInflationMonthlyRates: CPI_DATA,
      benchmarks: effectiveBenchmarks,
    },
    rawCsvBackup: {
      omfOpenCsv: OMF_OPEN_DATA,
      omfClosedCsv: OMF_CLOSED_DATA,
      transactionsCsv: TRANSACTIONS_DATA,
      dividendsCsv: DIVIDENDS_DATA,
      ppkCsv: PPK_DATA,
      ikePureCsv: IKE_DATA,
      turtlesHistoryCsv: TURTLES_HISTORY_DATA,
      cryptoCsv: KRYPTO_DATA,
      cashCsv: CASH_DATA,
    },
  };
};

export const downloadPortfolioExportJSON = (params: ExportPortfolioParams): string => {
  const payload = buildFullPortfolioExport(params);
  const jsonString = JSON.stringify(payload, null, 2);
  const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const today = new Date().toISOString().split('T')[0];
  const fileName = `old-man-fund-export-${today}.json`;

  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);

  return fileName;
};
