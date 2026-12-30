import {
  Body,
  Controller,
  Delete,
  Get,
  Optional,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import {
  AnalyzeSelectionDto,
  ClaimDecisionCardDto,
  ClearFailedNegotiationsDto,
  CreateShareRoundDto,
  DecisionCardFeedbackDto,
  DecisionCardInquiryDraftDto,
  DecisionCardStatusDto,
  EvaluateDecisionAlertsDto,
  MarkDirectMessagesReadDto,
  MarkShareRoundCopiedDto,
  ManagerPresenceDto,
  MessageReactionDto,
  RecordTelemetryEventsDto,
  RevokeDecisionClaimDto,
  SavePrivateCostOverlayDto,
  SendDirectMessageDto,
  SetItemDecisionDto,
  StartNegotiationsDto,
  UpdateNegotiationDto,
  UpdateShareRoundItemDto,
} from "./collaboration.dto.js";
import { CollaborationService } from "./collaboration.service.js";
import { DecisionCardService } from "./decision-card.service.js";
import { NegotiationScriptService } from "./negotiation-script.service.js";

@Controller("collaboration")
export class CollaborationController {
  constructor(
    private readonly collaboration: CollaborationService,
    private readonly negotiationScript: NegotiationScriptService,
    @Optional() private readonly decisionCards?: DecisionCardService,
  ) {}

  @Get("decision-cards")
  listDecisionCards(
    @Query("accountId") accountId: string,
    @Query("board")
    board?: "all" | "japan_value" | "resale_candidate" | "needs_facts",
    @Query("includeExpired") includeExpired?: string,
    @Query("asOf") asOf?: string,
    @Query("limit") limit?: string,
  ) {
    return this.decisionCards!.listDecisionBoards({
      accountId,
      board,
      includeExpired: includeExpired === "true",
      asOf,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post("decision-cards/:itemId/claim")
  claimDecisionCard(
    @Param("itemId") itemId: string,
    @Body() body: ClaimDecisionCardDto,
  ) {
    return this.decisionCards!.claimCard(itemId, body);
  }

  @Post("decision-cards/:itemId/revoke-claim")
  revokeDecisionClaim(
    @Param("itemId") itemId: string,
    @Body() body: RevokeDecisionClaimDto,
  ) {
    return this.decisionCards!.revokeClaim(itemId, body);
  }

  @Post("decision-cards/:itemId/status")
  updateDecisionCardStatus(
    @Param("itemId") itemId: string,
    @Body() body: DecisionCardStatusDto,
  ) {
    return this.decisionCards!.updateCardStatus(itemId, body);
  }

  @Post("decision-cards/:itemId/feedback")
  submitDecisionCardFeedback(
    @Param("itemId") itemId: string,
    @Body() body: DecisionCardFeedbackDto,
  ) {
    return this.decisionCards!.submitFeedback(itemId, body);
  }

  @Post("decision-cards/:itemId/inquiry-draft")
  decisionCardInquiryDraft(
    @Param("itemId") itemId: string,
    @Body() body: DecisionCardInquiryDraftDto,
  ) {
    return this.decisionCards!.generateInquiryDraft(itemId, body);
  }

  @Post("decision-cards/:itemId/private-cost")
  saveDecisionCardPrivateCost(
    @Param("itemId") itemId: string,
    @Body() body: SavePrivateCostOverlayDto,
  ) {
    return this.decisionCards!.savePrivateCostOverlay(itemId, body);
  }

  @Post("decision-cards/alerts/evaluate")
  evaluateDecisionAlerts(@Body() body: EvaluateDecisionAlertsDto) {
    return this.decisionCards!.evaluateAlerts(body);
  }

  @Post("telemetry/events")
  recordTelemetryEvents(@Body() body: RecordTelemetryEventsDto) {
    return this.decisionCards!.recordTelemetryEvents(body);
  }

  @Get("telemetry/baseline")
  telemetryBaseline(
    @Query("windowDays") windowDays?: string,
    @Query("surface") surface?: string,
    @Query("searchExperimentId") searchExperimentId?: string,
  ) {
    return this.decisionCards!.telemetryBaseline({
      windowDays: windowDays ? Number(windowDays) : undefined,
      surface,
      searchExperimentId,
    });
  }

  @Post("share-rounds/:id/negotiation-script")
  shareRoundNegotiationScript(@Param("id") id: string) {
    return this.negotiationScript.negotiationScript(id);
  }

  @Post("negotiation-analysis")
  negotiationAnalysis(@Body() body: AnalyzeSelectionDto) {
    return this.negotiationScript.analyzeSelection(body.items);
  }

  @Get("accounts")
  accounts(@Query("accountId") accountId?: string) {
    return this.collaboration.accounts(accountId);
  }

  @Post("presence")
  presence(@Body() body: ManagerPresenceDto) {
    return this.collaboration.presence(body.accountId);
  }

  @Get("messages")
  messages(
    @Query("accountId") accountId: string,
    @Query("after") after?: string,
  ) {
    return this.collaboration.messages(accountId, after);
  }

  @Post("messages")
  send(@Body() body: SendDirectMessageDto) {
    return this.collaboration.send(body);
  }

  @Post("messages/read")
  markRead(@Body() body: MarkDirectMessagesReadDto) {
    return this.collaboration.markRead(body);
  }

  @Post("messages/:messageId/reactions")
  addReaction(
    @Param("messageId") messageId: string,
    @Body() body: MessageReactionDto,
  ) {
    return this.collaboration.addReaction(messageId, body);
  }

  @Delete("messages/:messageId/reactions")
  removeReaction(
    @Param("messageId") messageId: string,
    @Body() body: MessageReactionDto,
  ) {
    return this.collaboration.removeReaction(messageId, body);
  }

  @Post("share-rounds")
  createShareRound(@Body() body: CreateShareRoundDto) {
    return this.collaboration.createShareRound(body);
  }

  @Get("share-rounds")
  shareRounds(@Query("accountId") accountId: string) {
    return this.collaboration.shareRounds(accountId);
  }

  @Get("share-rounds/:roundId")
  shareRound(
    @Param("roundId") roundId: string,
    @Query("accountId") accountId: string,
  ) {
    return this.collaboration.shareRound(accountId, roundId);
  }

  @Patch("share-rounds/:roundId/items/:itemId")
  updateShareRoundItem(
    @Param("roundId") roundId: string,
    @Param("itemId") itemId: string,
    @Body() body: UpdateShareRoundItemDto,
  ) {
    return this.collaboration.updateShareRoundItem(roundId, itemId, body);
  }

  @Get("decisions")
  decisions(@Query("accountId") accountId: string) {
    return this.collaboration.decisions(accountId);
  }

  @Post("decisions")
  setDecision(@Body() body: SetItemDecisionDto) {
    return this.collaboration.setDecision(body);
  }

  @Post("share-rounds/:roundId/mark-copied")
  markShareRoundCopied(
    @Param("roundId") roundId: string,
    @Body() body: MarkShareRoundCopiedDto,
  ) {
    return this.collaboration.markShareRoundCopied(roundId, body);
  }

  @Get("negotiations")
  negotiations(@Query("accountId") accountId: string) {
    return this.collaboration.negotiations(accountId);
  }

  @Post("negotiations/from-cart")
  startNegotiations(@Body() body: StartNegotiationsDto) {
    return this.collaboration.startNegotiations(body);
  }

  @Post("negotiations/failed/dislike")
  clearFailedNegotiations(@Body() body: ClearFailedNegotiationsDto) {
    return this.collaboration.clearFailedNegotiations(body.accountId);
  }

  @Post("negotiations/:caseId/status")
  updateNegotiation(
    @Param("caseId") caseId: string,
    @Body() body: UpdateNegotiationDto,
  ) {
    return this.collaboration.updateNegotiation(caseId, body);
  }
}
