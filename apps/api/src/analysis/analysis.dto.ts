import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateNested,
} from "class-validator";

export class TranslateDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(120)
  @IsString({ each: true })
  // Product descriptions can be long. Keep the complete public text for AI
  // translation instead of silently truncating it at a keyword-sized limit.
  @Length(1, 12_000, { each: true })
  texts!: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(120)
  @IsUUID("4", { each: true })
  itemIds?: string[];
}

export class BatchAllocationDto {
  @Type(() => Number) @IsNumber() @Min(0) batchTotalPackagingAndIntlShippingJpy!: number;
  @IsIn(["equal", "weight", "volume", "value_share"])
  allocationBasis!: "equal" | "weight" | "volume" | "value_share";
  @Type(() => Number) @IsNumber() @Min(0) itemWeightOrShare!: number;
  @Type(() => Number) @IsNumber() @Min(0) batchTotalWeightOrShare!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(1) partnerAdvanceRatio?: number;
}

export class ExchangeRateInputDto {
  @IsIn(["CNY_JPY", "JPY_CNY"]) pair!: "CNY_JPY" | "JPY_CNY";
  @Type(() => Number) @IsNumber() rate!: number;
  @IsString() fetchedAt!: string;
}

export class LocalCostScenarioDto {
  @IsOptional() @IsBoolean() chinaSourceEnabled?: boolean;
  @IsOptional() @IsIn(["E1", "E2", "E3"]) chinaEvidenceTier?: "E1" | "E2" | "E3";
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) chinaReferencePriceCny?: number;
  @IsOptional() @IsString() chinaObservedAt?: string;
  @IsOptional() @ValidateNested() @Type(() => ExchangeRateInputDto) exchangeRate?: ExchangeRateInputDto;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(1) platformFeeRate?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) chinaFulfillmentCny?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) japanItemPriceJpy?: number;
  @IsOptional() @IsBoolean() japanPriceIncludesShipping?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) buyerJapanShippingJpy?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) pickupTravelCostJpy?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) allocatedPackagingAndIntlShippingJpy?: number;
  @IsOptional() @ValidateNested() @Type(() => BatchAllocationDto) batchAllocation?: BatchAllocationDto;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) taxesPaymentAndReturnReserveJpy?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(1) adValoremItemCostRate?: number;
  @IsOptional() @Type(() => Number) @IsNumber() targetMinContributionJpy?: number;
  @IsOptional() @IsString() asOf?: string;
}

export class BlindEvalRequestDto {
  @IsString() packetId!: string;
  @IsOptional() @IsString() asOf?: string;
  @IsIn(["japan_value", "resale_candidate"])
  board!: "japan_value" | "resale_candidate";
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(50) targetTopK?: number;
  @IsArray() baselineTopK!: Array<{
    itemId: string;
    physicalUnitGroupId: string;
    titleRaw: string;
    rank: number;
    board: "japan_value" | "resale_candidate";
  }>;
  @IsArray() challengerTopK!: Array<{
    itemId: string;
    physicalUnitGroupId: string;
    titleRaw: string;
    rank: number;
    board: "japan_value" | "resale_candidate";
  }>;
  @IsOptional() grades?: Record<string, "approved" | "rejected" | "unreviewed">;
}
