import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AuthModule } from "./auth/auth.module.js";
import { AccountSessionGuard } from "./auth/session.guard.js";
import { HealthController } from "./health/health.controller.js";
import { HealthService } from "./health/health.service.js";
import { ItemsController } from "./items/items.controller.js";
import { ItemsService } from "./items/items.service.js";
import { PrismaService } from "./prisma.service.js";
import { TimeController } from "./time.controller.js";
import { MonitoringController } from "./monitoring/monitoring.controller.js";
import { MonitoringService } from "./monitoring/monitoring.service.js";
import { MonitoringConfigController } from "./monitoring/monitoring-config.controller.js";
import { MonitoringConfigService } from "./monitoring/monitoring-config.service.js";
import { ImportsController } from "./imports/imports.controller.js";
import { ImportsService } from "./imports/imports.service.js";
import { AnalysisController } from "./analysis/analysis.controller.js";
import { AnalysisService } from "./analysis/analysis.service.js";
import { MarketIntelController } from "./market-intel/market-intel.controller.js";
import { MarketIntelService } from "./market-intel/market-intel.service.js";
import { ContentPublishingController } from "./market-intel/content-publishing.controller.js";
import { ContentPublishingService } from "./market-intel/content-publishing.service.js";
import { AiModule } from "./ai/ai.module.js";
import { CartController } from "./cart/cart.controller.js";
import { CartService } from "./cart/cart.service.js";
import { ExchangeRateController } from "./exchange-rate/exchange-rate.controller.js";
import { ExchangeRateService } from "./exchange-rate/exchange-rate.service.js";
import { LogisticsModule } from "./logistics/logistics.module.js";
import { InventoryOrdersModule } from "./inventory-orders/inventory-orders.module.js";
import { CollaborationController } from "./collaboration/collaboration.controller.js";
import { CollaborationService } from "./collaboration/collaboration.service.js";
import { DecisionCardService } from "./collaboration/decision-card.service.js";
import { FinanceModule } from "./finance/finance.module.js";
import { ShipmentsModule } from "./shipments/shipments.module.js";
import { PushController } from "./push/push.controller.js";
import { PushService } from "./push/push.service.js";
import { NegotiationScriptService } from "./collaboration/negotiation-script.service.js";
import { ResaleModule } from "./resale/resale.module.js";

@Module({
  imports: [
    AiModule,
    AuthModule,
    LogisticsModule,
    InventoryOrdersModule,
    ResaleModule,
    FinanceModule,
    ShipmentsModule,
  ],
  controllers: [
    HealthController,
    TimeController,
    MonitoringController,
    MonitoringConfigController,
    ItemsController,
    ImportsController,
    AnalysisController,
    MarketIntelController,
    ContentPublishingController,
    CartController,
    ExchangeRateController,
    CollaborationController,
    PushController,
  ],
  providers: [
    { provide: APP_GUARD, useClass: AccountSessionGuard },
    PrismaService,
    HealthService,
    ItemsService,
    MonitoringService,
    MonitoringConfigService,
    ImportsService,
    AnalysisService,
    MarketIntelService,
    ContentPublishingService,
    CartService,
    ExchangeRateService,
    CollaborationService,
    DecisionCardService,
    NegotiationScriptService,
    PushService,
  ],
})
export class AppModule {}
