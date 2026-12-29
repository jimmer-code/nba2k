/**
 * Headless game boundary.
 *
 * The standalone Telegram process depends on this module instead of importing
 * the web application. The established server engine remains the single
 * source of truth for transactions, audit events and game rules.
 */
import * as engine from "../server/engine";

export type GameService = {
  createSave: typeof engine.createSave;
  listSaves: typeof engine.listSaves;
  getSave: typeof engine.getSave;
  deleteSave: typeof engine.deleteSave;
  advanceSim: typeof engine.advanceSim;
  getGmState: typeof engine.getGmState;
  startGmCareer: typeof engine.startGmCareer;
  advanceGm: typeof engine.advanceGm;
  resolveGmDecision: typeof engine.resolveGmDecision;
  setGmTactics: typeof engine.setGmTactics;
  getPhaseState: typeof engine.getPhaseState;
  getEvents: typeof engine.getEvents;
  validateTradeOnServer: typeof engine.validateTradeOnServer;
  getAiTradeFeedback: typeof engine.getAiTradeFeedback;
  requestTradeOffers: typeof engine.requestTradeOffers;
  listTradeNegotiations: typeof engine.listTradeNegotiations;
  counterTradeNegotiation: typeof engine.counterTradeNegotiation;
  acceptTradeNegotiation: typeof engine.acceptTradeNegotiation;
  rejectTradeNegotiation: typeof engine.rejectTradeNegotiation;
  executeTrade: typeof engine.executeTrade;
  listInboundOffers: typeof engine.listInboundOffers;
  respondInboundOffer: typeof engine.respondInboundOffer;
  getScoutingBoard: typeof engine.getScoutingBoard;
  scoutProspect: typeof engine.scoutProspect;
  getDraftPackages: typeof engine.getDraftPackages;
  acceptDraftPackage: typeof engine.acceptDraftPackage;
  getRingOfHonor: typeof engine.getRingOfHonor;
  honorPlayer: typeof engine.honorPlayer;
  getCoaching: typeof engine.getCoaching;
  setGmScheme: typeof engine.setGmScheme;
  setPlayerLoad: typeof engine.setPlayerLoad;
  getFaMarket: typeof engine.getFaMarket;
  openFaBid: typeof engine.openFaBid;
  respondFaBid: typeof engine.respondFaBid;
  scoutUpcomingClass: typeof engine.scoutUpcomingClass;
  getDraftBoard: typeof engine.getDraftBoard;
  getDraftOrder: typeof engine.getDraftOrder;
  makeDraftPick: typeof engine.makeDraftPick;
  startFreeAgency: typeof engine.startFreeAgency;
  startNewSeason: typeof engine.startNewSeason;
  submitFaOffer: typeof engine.submitFaOffer;
  previewFaOffer: typeof engine.previewFaOffer;
  waivePlayer: typeof engine.waivePlayer;
  declineOption: typeof engine.declineOption;
  exerciseOption: typeof engine.exerciseOption;
  extendContract: typeof engine.extendContract;
  respondOfferSheet: typeof engine.respondOfferSheet;
  listOfferSheets: typeof engine.listOfferSheets;
  setRotation: typeof engine.setRotation;
  setGodMode: typeof engine.setGodMode;
  godForceTrade: typeof engine.godForceTrade;
  godOp: typeof engine.godOp;
  getChemistry: typeof engine.getChemistry;
  getTeamAssets: typeof engine.getTeamAssets;
  getLeagueOverview: typeof engine.getLeagueOverview;
  getUpcomingGames: typeof engine.getUpcomingGames;
  getRecentGames: typeof engine.getRecentGames;
};

/** Return the stable service object used by every non-web adapter. */
export function createGameService(): GameService {
  return {
    createSave: engine.createSave,
    listSaves: engine.listSaves,
    getSave: engine.getSave,
    deleteSave: engine.deleteSave,
    advanceSim: engine.advanceSim,
    getGmState: engine.getGmState,
    startGmCareer: engine.startGmCareer,
    advanceGm: engine.advanceGm,
    resolveGmDecision: engine.resolveGmDecision,
    setGmTactics: engine.setGmTactics,
    getPhaseState: engine.getPhaseState,
    getEvents: engine.getEvents,
    validateTradeOnServer: engine.validateTradeOnServer,
    getAiTradeFeedback: engine.getAiTradeFeedback,
    requestTradeOffers: engine.requestTradeOffers,
    listTradeNegotiations: engine.listTradeNegotiations,
    counterTradeNegotiation: engine.counterTradeNegotiation,
    acceptTradeNegotiation: engine.acceptTradeNegotiation,
    rejectTradeNegotiation: engine.rejectTradeNegotiation,
    executeTrade: engine.executeTrade,
    listInboundOffers: engine.listInboundOffers,
    respondInboundOffer: engine.respondInboundOffer,
    getScoutingBoard: engine.getScoutingBoard,
    scoutProspect: engine.scoutProspect,
    getDraftPackages: engine.getDraftPackages,
    acceptDraftPackage: engine.acceptDraftPackage,
    getRingOfHonor: engine.getRingOfHonor,
    honorPlayer: engine.honorPlayer,
    getCoaching: engine.getCoaching,
    setGmScheme: engine.setGmScheme,
    setPlayerLoad: engine.setPlayerLoad,
    getFaMarket: engine.getFaMarket,
    openFaBid: engine.openFaBid,
    respondFaBid: engine.respondFaBid,
    scoutUpcomingClass: engine.scoutUpcomingClass,
    getDraftBoard: engine.getDraftBoard,
    getDraftOrder: engine.getDraftOrder,
    makeDraftPick: engine.makeDraftPick,
    startFreeAgency: engine.startFreeAgency,
    startNewSeason: engine.startNewSeason,
    submitFaOffer: engine.submitFaOffer,
    previewFaOffer: engine.previewFaOffer,
    waivePlayer: engine.waivePlayer,
    declineOption: engine.declineOption,
    exerciseOption: engine.exerciseOption,
    extendContract: engine.extendContract,
    respondOfferSheet: engine.respondOfferSheet,
    listOfferSheets: engine.listOfferSheets,
    setRotation: engine.setRotation,
    setGodMode: engine.setGodMode,
    godForceTrade: engine.godForceTrade,
    godOp: engine.godOp,
    getChemistry: engine.getChemistry,
    getTeamAssets: engine.getTeamAssets,
    getLeagueOverview: engine.getLeagueOverview,
    getUpcomingGames: engine.getUpcomingGames,
    getRecentGames: engine.getRecentGames,
  };
}

export const gameService = createGameService();

export * from "../server/engine";
