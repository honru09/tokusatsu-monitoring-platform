import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

export class SendDirectMessageDto {
  @IsString()
  senderId!: string;

  @IsString()
  recipientId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1200)
  text?: string;

  @IsOptional()
  @IsString()
  itemId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  itemIds?: string[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  targetPriceYen?: number;

  @IsOptional()
  @IsObject()
  itemTargets?: Record<string, number>;

  @IsOptional()
  @IsString()
  replyToId?: string;

  @IsOptional()
  @IsString()
  forwardedFromId?: string;
}

export class MarkDirectMessagesReadDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  messageIds?: string[];
}

export class MessageReactionDto {
  @IsString()
  accountId!: string;

  @IsString()
  @IsIn([
    "heart",
    "agree",
    "check",
    "knife",
    "like",
    "negotiation_success",
    "negotiation_failed",
  ])
  reaction!:
    | "heart"
    | "agree"
    | "check"
    | "knife"
    | "like"
    | "negotiation_success"
    | "negotiation_failed";
}

export class ManagerPresenceDto {
  @IsString()
  accountId!: string;
}

export class StartNegotiationsDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  itemIds?: string[];
}

export class UpdateNegotiationDto {
  @IsString()
  accountId!: string;

  @IsString()
  @IsIn(["in_progress", "success", "failed"])
  status!: "in_progress" | "success" | "failed";
}

export class ClearFailedNegotiationsDto {
  @IsString()
  accountId!: string;
}

export class SetItemDecisionDto {
  @IsString()
  accountId!: string;

  @IsString()
  itemId!: string;

  @IsString()
  @IsIn(["want", "negotiate", "pass", "bought"])
  status!: "want" | "negotiate" | "pass" | "bought";

  @IsOptional()
  @IsString()
  roundId?: string;

  @IsOptional()
  @IsString()
  messageId?: string;
}

export class ShareRoundItemDto {
  @IsString()
  itemId!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  targetPriceYen?: number;
}

export class CreateShareRoundDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ShareRoundItemDto)
  items!: ShareRoundItemDto[];
}

export class AnalyzeSelectionItemDto {
  @IsString()
  itemId!: string;

  @IsOptional()
  @IsString()
  roundId?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  targetPriceYen?: number | null;
}

export class AnalyzeSelectionDto {
  // Present so the session guard can overwrite it with the token identity;
  // the analysis itself does not depend on who asks.
  @IsString()
  accountId!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AnalyzeSelectionItemDto)
  items!: AnalyzeSelectionItemDto[];
}

export class MarkShareRoundCopiedDto {
  @IsOptional()
  @IsString()
  accountId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  itemIds?: string[];
}

export class UpdateShareRoundItemDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsBoolean()
  copied?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  targetPriceYen?: number | null;
}

export class ClaimDecisionCardDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(30_000)
  leaseMs?: number;
}

export class RevokeDecisionClaimDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  @IsOptional()
  @IsBoolean()
  returnToNeedsFacts?: boolean;
}

export class DecisionCardStatusDto {
  @IsString()
  accountId!: string;

  @IsString()
  @IsIn(["unreviewed", "needs_facts", "skipped", "handled"])
  status!: "unreviewed" | "needs_facts" | "skipped" | "handled";
}

export class DecisionCardFeedbackDto {
  @IsString()
  accountId!: string;

  @IsString()
  @IsIn([
    "wrong_ip",
    "wrong_version",
    "parts_as_complete",
    "wrong_shipping",
    "wrong_quantity",
    "wrong_merge",
    "inactive_listing",
    "insufficient_comps",
    "missed_opportunity",
    "no_need_to_buy",
  ])
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  field?: string;

  @IsOptional()
  oldValue?: unknown;

  @IsOptional()
  newValue?: unknown;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  evidenceSnippet?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class DecisionCardInquiryDraftDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsBoolean()
  includeCombineShipping?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  localTargetPriceYen?: number | null;
}

export class SavePrivateCostOverlayDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @Type(() => Number)
  targetContributionJpy?: number | null;

  @IsOptional()
  @Type(() => Number)
  partnerAdvanceRatio?: number | null;

  @IsOptional()
  @Type(() => Number)
  chinaPlatformFeeRate?: number | null;

  @IsOptional()
  @Type(() => Number)
  chinaFulfillmentCny?: number | null;

  @IsOptional()
  @Type(() => Number)
  internationalShippingJpy?: number | null;

  @IsOptional()
  @Type(() => Number)
  pickupTravelJpy?: number | null;

  @IsOptional()
  @Type(() => Number)
  packagingJpy?: number | null;

  @IsOptional()
  @Type(() => Number)
  taxAndReserveJpy?: number | null;
}

export class EvaluateDecisionAlertsDto {
  @IsString()
  accountId!: string;

  @IsOptional()
  @IsString()
  asOf?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  dailyLimit?: number;

  @IsOptional()
  @IsBoolean()
  commitSent?: boolean;
}

export class RecommendationTelemetryEventItemDto {
  @IsString()
  @IsIn(["impression", "click", "reject", "review_complete"])
  eventType!: "impression" | "click" | "reject" | "review_complete";

  @IsString()
  @MaxLength(64)
  surface!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  board?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  itemId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  physicalUnitGroupId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  rejectReason?: string | null;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined || value === ""
      ? undefined
      : Number(value),
  )
  @IsInt()
  @Min(0)
  reviewDurationMs?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  searchExperimentId?: string | null;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined || value === ""
      ? undefined
      : Number(value),
  )
  @IsInt()
  @Min(1)
  rankPosition?: number | null;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown> | null;
}

export class RecordTelemetryEventsDto {
  @IsOptional()
  @IsString()
  accountId?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RecommendationTelemetryEventItemDto)
  events!: RecommendationTelemetryEventItemDto[];
}
