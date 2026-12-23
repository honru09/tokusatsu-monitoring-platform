import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma.service.js";
import { summarizeFinanceCostsByPayer } from "./ledger-category.js";

@Injectable()
export class FinanceService {
  constructor(private readonly prisma: PrismaService) {}

  async summary() {
    const [bundles, salesAggregate] = await Promise.all([
      // Only unarchived bundles count as cost, matching the purchases
      // ledger (listPurchases / listPurchaseBundles both filter
      // archivedAt: null). Archived bundles are the emptied shells left
      // behind when a single-item bundle is merged into another one:
      // their members (and the spend) moved to the surviving bundle, but
      // the shell keeps its old totalPurchaseAmount for the audit trail,
      // so summing it here would double-count that spend.
      this.prisma.purchaseBundle.findMany({
        where: { archivedAt: null },
        select: {
          totalPurchaseAmount: true,
          payer: true,
          inventoryOrder: { select: { platform: true } },
          purchases: {
            select: {
              purchaseAmount: true,
              amountAllocated: true,
              item: {
                select: {
                  sourceData: true,
                  source: { select: { key: true, displayName: true } },
                },
              },
            },
          },
        },
      }),
      // Income comes from sales_records (JPY): ResaleListing has no sold
      // status or JPY sale price — its statuses are a listing pipeline
      // (draft/queued/published/...), so it cannot represent sale income.
      this.prisma.salesRecord.aggregate({
        _sum: { salePrice: true },
      }),
    ]);

    const breakdown = summarizeFinanceCostsByPayer(bundles);
    const totalIncomeYen = salesAggregate._sum.salePrice ?? 0;

    return {
      totalCostYen: breakdown.totalCostYen,
      goodsCostYen: breakdown.goodsCostYen,
      transportCostYen: breakdown.transportCostYen,
      postageCostYen: breakdown.postageCostYen,
      otherCostYen: breakdown.otherCostYen,
      wangCostYen: breakdown.wangCostYen,
      longCostYen: breakdown.longCostYen,
      wang: breakdown.wang,
      long: breakdown.long,
      totalIncomeYen,
      netProfitYen: totalIncomeYen - breakdown.totalCostYen,
      serverTime: new Date().toISOString(),
    };
  }
}
