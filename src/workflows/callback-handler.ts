import { hash } from "../rewards-api";
import { DomainError } from "../domain/errors";
import { CustomerMergeRepository } from "../database/customer-merge-repository";
import { CustomerSplitRepository } from "../database/customer-split-repository";
import { customerMergeFingerprint } from "../domain/customer-merge";
import { customerSplitAccountCount } from "../domain/customer-split";
import { normalizePhone } from "../domain/phone";
import {
  customerIdentifierValue,
  identifierDisplayValue,
  identifierTypeLabel,
  normalizeEmail,
  normalizeUsername,
  type CustomerIdentifierInput,
  type CustomerIdentifierType
} from "../domain/customer-identity";
import { leaderboardPeriods } from "../domain/leaderboard";
import { EARNING_POLICY_ID } from "../domain/rewards";
import { newStateToken, type StateLookup } from "../database/state-repository";
import {
  backCancelKeyboard,
  addCustomerIdentityKeyboard,
  customerActionsKeyboard,
  dashboardKeyboard,
  confirmKeyboard,
  leaderboardMenuKeyboard,
  leaderboardPeriodsKeyboard,
  leaderboardResetKeyboard,
  leaderboardResultKeyboard,
  identityRemoveConfirmKeyboard,
  customerSplitConfirmKeyboard,
  manageCustomerKeyboard,
  manageTestAccountKeyboard,
  testAccountConfirmKeyboard,
  selectionKeyboard,
  skipNoteKeyboard,
  toolsKeyboard
} from "../telegram/keyboards";
import {
  BRAND,
  BRAND_NAME_HTML,
  addCustomerSuccessMessage,
  fullNumberSearchPrompt,
  dashboardMessage,
  helpMessage,
  leaderboardMenuMessage,
  leaderboardMessage,
  leaderboardResetConfirmationMessage,
  leaderboardResetSuccessMessage,
  identityChangeSuccessMessage,
  customerMergeSuccessMessage,
  customerSplitConfirmationMessage,
  customerSplitSuccessMessage,
  identifierInputPromptText,
  identityRemoveConfirmationMessage,
  manageCustomerMessage,
  manageTestAccountMessage,
  manualAddSuccessMessage,
  purchaseSuccessMessage,
  redemptionSuccessMessage,
  selectionMessage,
  suffixSearchPrompt,
  testAccountChangeSuccessMessage,
  testAccountConfirmationMessage,
  toolsMenuMessage,
  usernameSearchPrompt
} from "../telegram/messages";
import type { ConversationState, LeaderboardPeriodType } from "../types/models";
import { editOrSendFallback, type ActiveMessageTarget } from "../telegram/active-message";
import type { InlineKeyboardMarkup } from "../telegram/types";
import { escapeHtml } from "../utils/html";
import {
  operationFromCode,
  pointConfirmation,
  customerManagementPanel,
  promptAfterSelection,
  showHistory,
  showSearchResults,
  showDashboard,
  startOperation
} from "./common";
import type { WorkflowContext } from "./context";

const display = async (
  context: WorkflowContext,
  target: ActiveMessageTarget,
  text: string,
  replyMarkup?: InlineKeyboardMarkup
): Promise<void> => {
  await editOrSendFallback(context.telegram, target, text, replyMarkup);
};

const stale = async (context: WorkflowContext, target: ActiveMessageTarget): Promise<void> => {
  await display(
    context,
    target,
    `${BRAND}\n\n⚠️ This button is stale or does not match the current operation. Use /restart or /cancel.`
  );
};

const resolveStateForToken = async (
  context: WorkflowContext,
  adminId: string,
  target: ActiveMessageTarget,
  token: string,
  initialLookup?: StateLookup
): Promise<ConversationState | null> => {
  const result = initialLookup ?? await context.states.get(adminId);
  if (result.state === null) {
    await display(
      context,
      target,
      result.expired
        ? `${BRAND}\n\n⏱️ This operation expired. Please start again.`
        : `${BRAND}\n\n⚠️ There is no active operation. Use /start.`
    );
    return null;
  }
  if (result.state.payload.token !== token) {
    await stale(context, target);
    return null;
  }
  return result.state;
};

const selectMatchesCurrentSearch = (state: ConversationState, phone: string | null): boolean => {
  if (state.searchQuery === null || phone === null || state.selectionMode !== "PHONE_SUFFIX") return false;
  return phone.endsWith(state.searchQuery);
};

const identifierTypeFromCode = (code: string): CustomerIdentifierType | null => {
  switch (code) {
    case "p": return "WHATSAPP_PHONE";
    case "w": return "WHATSAPP_USERNAME";
    case "t": return "TELEGRAM_USERNAME";
    case "e": return "EMAIL";
    default: return null;
  }
};

const identifierFromStoredValue = (
  type: CustomerIdentifierType,
  value: string
): CustomerIdentifierInput => type === "WHATSAPP_PHONE"
  ? { type, phone: normalizePhone(value) }
  : type === "EMAIL" ? {type,email:normalizeEmail(value)}
  : { type, username: normalizeUsername(type, value) };

const identifierInputPrompt = (type: CustomerIdentifierType, addingCustomer: boolean): string => {
  const action = addingCustomer ? "Add New Customer" : `Add or Change ${identifierTypeLabel(type)}`;
  return `${BRAND}\n\n➕ <b>${action}</b>\n\n${identifierInputPromptText(type)}`;
};

const identityFailureMessage = (error: DomainError): string => {
  switch (error.code) {
    case "IDENTIFIER_CONFLICT":
      return "⚠️ That identifier now belongs to another customer. No records were merged or changed.";
    case "IDENTIFIER_STALE":
      return "⚠️ The customer's identifiers changed after this confirmation was prepared. No further change was made.";
    case "LAST_IDENTIFIER":
      return "⚠️ A customer's final identifier cannot be removed.";
    default:
      return `⚠️ ${error.message}`;
  }
};

const confirmMutation = async (
  context: WorkflowContext,
  state: ConversationState,
  target: ActiveMessageTarget,
  updateId: number
): Promise<void> => {
  if (
    state.selectedCustomerId === null
    || state.payload.pointUnits === undefined
    || state.payload.expectedBalanceUnits === undefined
  ) {
    await stale(context, target);
    return;
  }
  const type = state.currentStep === "CONFIRM_PURCHASE"
    ? "PURCHASE"
    : state.currentStep === "CONFIRM_MANUAL_ADD"
      ? "MANUAL_ADD"
      : state.currentStep === "CONFIRM_REDEEM"
        ? "REDEEM"
        : null;
  if (type === null) {
    await stale(context, target);
    return;
  }
  if (state.activeOperation !== type) {
    await stale(context, target);
    return;
  }
  if (type === "PURCHASE" && state.payload.earningPolicyId !== EARNING_POLICY_ID) {
    await context.states.clearIfCurrent(state);
    await display(
      context,
      target,
      `${BRAND}\n\n⚠️ The reward policy changed after this purchase was calculated. No points were changed. Please restart the purchase from the dashboard.`,
      dashboardKeyboard()
    );
    return;
  }
  try {
    const result = await context.mutations.mutate({
      customerId: state.selectedCustomerId,
      type,
      pointUnits: state.payload.pointUnits,
      purchaseAmountBdt: type === "PURCHASE" ? state.payload.purchaseAmountBdt ?? null : null,
      note: type === "MANUAL_ADD" ? state.payload.note ?? null : null,
      telegramUpdateId: updateId,
      expectedBalanceUnits: state.payload.expectedBalanceUnits
    });
    if (type === "PURCHASE") {
      if (state.payload.purchaseAmountBdt === undefined) throw new Error("Purchase state is incomplete.");
      await display(
        context,
        target,
        purchaseSuccessMessage(result.customer, state.payload.purchaseAmountBdt, state.payload.pointUnits)
      );
    } else if (type === "MANUAL_ADD") {
      await display(
        context,
        target,
        manualAddSuccessMessage(result.customer, state.payload.pointUnits, state.payload.note ?? null)
      );
    } else {
      await display(
        context,
        target,
        redemptionSuccessMessage(result.customer, state.payload.pointUnits, result.transactionRewardRoundedBdt)
      );
    }
    await context.states.clearIfCurrent(state);
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === "BALANCE_CONFLICT" || error.code === "INSUFFICIENT_BALANCE")) {
      await context.states.clearIfCurrent(state);
      await display(
        context,
        target,
        `${BRAND}\n\n⚠️ The balance changed or is insufficient. No points were changed. Please start the operation again.`
      );
      return;
    }
    throw error;
  }
};

const handleExport = async (
  context: WorkflowContext,
  state: ConversationState,
  target: ActiveMessageTarget,
  updateId: number,
  choice: string
): Promise<void> => {
  if (state.currentStep !== "SELECT_EXPORT" || !["c", "t", "a"].includes(choice)) {
    await stale(context, target);
    return;
  }
  const claimed = await context.idempotency.claim(updateId, "EXPORT");
  if (!claimed) {
    await display(context, target, `${BRAND}\n\nℹ️ This export request was already processed.`);
    return;
  }
  try {
    let progress = await context.idempotency.getExportProgress(updateId);
    if (
      (choice === "c" || choice === "a")
      && progress !== "CUSTOMERS_SENT"
      && progress !== "BOTH_SENT"
    ) {
      const file = await context.exports.customersCsv();
      await context.telegram.sendDocument(
        target.chatId,
        file.filename,
        file.contents,
        `${BRAND_NAME_HTML} customer balances`
      );
      progress = choice === "a" ? "CUSTOMERS_SENT" : "BOTH_SENT";
      await context.idempotency.setExportProgress(updateId, progress);
    }
    if (
      (choice === "t" || choice === "a")
      && progress !== "TRANSACTIONS_SENT"
      && progress !== "BOTH_SENT"
    ) {
      const file = await context.exports.transactionsCsv();
      await context.telegram.sendDocument(
        target.chatId,
        file.filename,
        file.contents,
        `${BRAND_NAME_HTML} transaction history`
      );
      progress = "BOTH_SENT";
      await context.idempotency.setExportProgress(updateId, progress);
    }
    await context.idempotency.complete(updateId);
    await display(context, target, `${BRAND}\n\n✅ Export sent successfully.`);
    await context.states.clearIfCurrent(state);
  } catch (error: unknown) {
    await context.idempotency.fail(updateId);
    if (error instanceof DomainError && error.code === "EXPORT_TOO_LARGE") {
      await display(
        context,
        target,
        `${BRAND}\n\n⚠️ The export is too large for Telegram. No data was silently truncated.\n\nUse the Wrangler D1 export method documented in README.md.`
      );
      return;
    }
    throw error;
  }
};

export const handleCallback = async (
  context: WorkflowContext,
  adminId: string,
  chatId: number,
  updateId: number,
  data: string,
  messageId: number | null,
  initialLookup: StateLookup
): Promise<void> => {
  const target: ActiveMessageTarget = { chatId, messageId };
  const clearInitialState = async (): Promise<void> => {
    if (initialLookup.state !== null) {
      await context.states.clearIfCurrent(initialLookup.state);
    }
  };
  const stateForToken = async (
    callbackContext: WorkflowContext,
    callbackAdminId: string,
    callbackTarget: ActiveMessageTarget,
    token: string,
    refresh = false
  ): Promise<ConversationState | null> => resolveStateForToken(
    callbackContext,
    callbackAdminId,
    callbackTarget,
    token,
    refresh ? undefined : initialLookup
  );
  if (data === "help") {
    await display(context, target, helpMessage(), toolsKeyboard());
    return;
  }
  if (data === "tools") {
    await clearInitialState();
    await display(context, target, toolsMenuMessage(), toolsKeyboard());
    return;
  }
  if (data === "dashboard") {
    await clearInitialState();
    await showDashboard(context, chatId, target);
    return;
  }
  if (data === "cancel") {
    await clearInitialState();
    const summary = await context.dashboard.summary();
    const dashboard = dashboardMessage(summary).replace(`${BRAND}\n\n`, "");
    await display(
      context,
      target,
      `${BRAND}\n\n✅ The current operation was cancelled.\n\n${dashboard}`,
      dashboardKeyboard()
    );
    return;
  }

  let match = /^begin:([PMRBAHELUT])$/.exec(data);
  if (match?.[1] !== undefined) {
    const operation = operationFromCode(match[1]);
    if (operation === null) return stale(context, target);
    await startOperation(context, adminId, chatId, operation, updateId, target);
    return;
  }

  match = /^lb:(w|m):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    if (state === null || state.activeOperation !== "LEADERBOARD" || state.currentStep !== "LEADERBOARD_MENU") {
      await stale(context, target);
      return;
    }
    const type: LeaderboardPeriodType = match[1] === "w" ? "WEEK" : "MONTH";
    const periods = leaderboardPeriods(type);
    const saved = await context.states.save({
      ...state,
      currentStep: type === "WEEK" ? "LEADERBOARD_WEEKLY" : "LEADERBOARD_MONTHLY",
      payload: { token: state.payload.token }
    });
    await display(
      context,
      target,
      `${BRAND}\n\nSelect a ${type === "WEEK" ? "weekly" : "monthly"} leaderboard period:`,
      leaderboardPeriodsKeyboard(type, periods, saved.payload.token)
    );
    return;
  }

  match = /^lbv:(w|m):(\d):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[3]);
    const type: LeaderboardPeriodType = match[1] === "w" ? "WEEK" : "MONTH";
    const expectedStep = type === "WEEK" ? "LEADERBOARD_WEEKLY" : "LEADERBOARD_MONTHLY";
    const index = Number(match[2]);
    const periods = leaderboardPeriods(type);
    const period = periods[index];
    if (
      state === null
      || state.activeOperation !== "LEADERBOARD"
      || state.currentStep !== expectedStep
      || !Number.isSafeInteger(index)
      || period === undefined
    ) {
      await stale(context, target);
      return;
    }
    const entries = await context.leaderboards.list(period);
    await display(
      context,
      target,
      leaderboardMessage(period, entries),
      leaderboardResultKeyboard(type, index, state.payload.token)
    );
    return;
  }

  match = /^lb:back:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (
      state === null
      || state.activeOperation !== "LEADERBOARD"
      || state.currentStep === "CONFIRM_LEADERBOARD_RESET"
    ) {
      await stale(context, target);
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "LEADERBOARD_MENU",
      payload: { token: state.payload.token }
    });
    await display(
      context,
      target,
      leaderboardMenuMessage(),
      leaderboardMenuKeyboard(saved.payload.token)
    );
    return;
  }

  match = /^lbr:(w|m):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    if (state === null || state.activeOperation !== "LEADERBOARD" || state.currentStep !== "LEADERBOARD_MENU") {
      await stale(context, target);
      return;
    }
    const type: LeaderboardPeriodType = match[1] === "w" ? "WEEK" : "MONTH";
    const period = leaderboardPeriods(type)[0];
    if (period === undefined) throw new Error("Current leaderboard period is unavailable.");
    const saved = await context.states.save({
      ...state,
      currentStep: "CONFIRM_LEADERBOARD_RESET",
      payload: {
        token: newStateToken(),
        leaderboardResetType: type,
        leaderboardResetPeriodKey: period.key
      }
    });
    await display(
      context,
      target,
      leaderboardResetConfirmationMessage(type, period.label),
      leaderboardResetKeyboard(type, saved.payload.token)
    );
    return;
  }

  match = /^lbc:(w|m):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2], true);
    const type: LeaderboardPeriodType = match[1] === "w" ? "WEEK" : "MONTH";
    if (
      state === null
      || state.activeOperation !== "LEADERBOARD"
      || state.currentStep !== "CONFIRM_LEADERBOARD_RESET"
      || state.payload.leaderboardResetType !== type
      || state.payload.leaderboardResetPeriodKey === undefined
    ) {
      await stale(context, target);
      return;
    }
    const current = leaderboardPeriods(type)[0];
    if (current === undefined || current.key !== state.payload.leaderboardResetPeriodKey) {
      await context.states.clearIfCurrent(state);
      await stale(context, target);
      return;
    }
    const result = await context.leaderboards.resetCurrent(
      type,
      state.payload.leaderboardResetPeriodKey,
      updateId,
      adminId
    );
    await display(
      context,
      target,
      leaderboardResetSuccessMessage(type, result.period.label, result.duplicate),
      dashboardKeyboard()
    );
    await context.states.clearIfCurrent(state);
    return;
  }

  match = /^testchange:([tc]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    const nextIsTest = match[1] === "t";
    if (
      state === null
      || state.activeOperation !== "MANAGE_TEST_ACCOUNT"
      || state.currentStep !== "MANAGE_TEST_ACCOUNT"
      || state.selectedCustomerId === null
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null || customer.isTest === nextIsTest) {
      await stale(context, target);
      return;
    }
    if (!nextIsTest && customer.pointBalanceUnits !== 0) {
      await display(
        context,
        target,
        `${BRAND}\n\n⚠️ Redeem all remaining points before converting this test account.\n\n${manageTestAccountMessage(customer).replace(`${BRAND}\n\n`, "")}`,
        manageTestAccountKeyboard(customer, state.payload.token)
      );
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "CONFIRM_TEST_ACCOUNT_CHANGE",
      payload: {
        token: newStateToken(),
        expectedIsTest: customer.isTest
      }
    });
    await display(
      context,
      target,
      testAccountConfirmationMessage(customer, nextIsTest),
      testAccountConfirmKeyboard(nextIsTest, saved.payload.token)
    );
    return;
  }

  match = /^testback:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (
      state === null
      || state.activeOperation !== "MANAGE_TEST_ACCOUNT"
      || state.currentStep !== "CONFIRM_TEST_ACCOUNT_CHANGE"
      || state.selectedCustomerId === null
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) {
      await stale(context, target);
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "MANAGE_TEST_ACCOUNT",
      payload: { token: newStateToken() }
    });
    await display(
      context,
      target,
      manageTestAccountMessage(customer),
      manageTestAccountKeyboard(customer, saved.payload.token)
    );
    return;
  }

  match = /^testconfirm:([tc]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2], true);
    const nextIsTest = match[1] === "t";
    if (
      state === null
      || state.activeOperation !== "MANAGE_TEST_ACCOUNT"
      || state.currentStep !== "CONFIRM_TEST_ACCOUNT_CHANGE"
      || state.selectedCustomerId === null
      || state.payload.expectedIsTest === undefined
      || state.payload.expectedIsTest === nextIsTest
    ) {
      await stale(context, target);
      return;
    }
    try {
      const result = await context.customers.changeTestAccountStatus(
        state.selectedCustomerId,
        state.payload.expectedIsTest,
        nextIsTest,
        new Date().toISOString(),
        state
      );
      await display(
        context,
        target,
        testAccountChangeSuccessMessage(result.customer, result.duplicate),
        toolsKeyboard()
      );
      await context.states.clearIfCurrent(state);
    } catch (error: unknown) {
      if (!(error instanceof DomainError) || ![
        "IDENTIFIER_STALE",
        "TEST_ACCOUNT_BALANCE"
      ].includes(error.code)) {
        throw error;
      }
      const customer = await context.customers.findById(state.selectedCustomerId);
      const active = (await context.states.get(adminId)).state;
      if (active?.updatedAtUtc !== state.updatedAtUtc || active.operationStartedUpdateId !== state.operationStartedUpdateId) {
        await stale(context, target);
        return;
      }
      if (customer === null) {
        await context.states.clearIfCurrent(state);
        await showDashboard(context, chatId, target);
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "MANAGE_TEST_ACCOUNT",
        payload: { token: newStateToken() }
      });
      await display(
        context,
        target,
        `${BRAND}\n\n⚠️ ${escapeHtml(error.message)}\n\n${manageTestAccountMessage(customer).replace(`${BRAND}\n\n`, "")}`,
        manageTestAccountKeyboard(customer, saved.payload.token)
      );
    }
    return;
  }

  match = /^back:([sfanuic]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const destination = match[1];
    const state = await stateForToken(context, adminId, target, match[2]);
    if (state === null) return;
    const nextToken = newStateToken();

    if (destination === "s") {
      const allowedSteps = [
        "AWAIT_SEARCH",
        "AWAIT_FULL_NUMBER",
        "SHOW_RESULTS",
        "SHOW_HISTORY",
        "AWAIT_PURCHASE_AMOUNT",
        "AWAIT_POINT_AMOUNT",
        "MANAGE_CUSTOMER",
        "AWAIT_IDENTITY_VALUE",
        "CONFIRM_IDENTITY_CHANGE",
        "CONFIRM_IDENTITY_REMOVE",
        "CONFIRM_CUSTOMER_MERGE",
        "CONFIRM_CUSTOMER_SPLIT",
        "MANAGE_TEST_ACCOUNT",
        "CONFIRM_TEST_ACCOUNT_CHANGE"
      ];
      if (
        !allowedSteps.includes(state.currentStep)
        || state.activeOperation === "ADD_CUSTOMER"
        || state.activeOperation === "EXPORT"
        || state.activeOperation === "LEADERBOARD"
      ) {
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "SELECT_MODE",
        selectionMode: null,
        selectedCustomerId: null,
        searchQuery: null,
        searchPage: 0,
        payload: { token: nextToken }
      });
      await display(
        context,
        target,
        selectionMessage(state.activeOperation),
        selectionKeyboard(saved.payload.token)
      );
      return;
    }

    if (destination === "f") {
      if (
        state.currentStep !== "CONFIRM_CREATE_FOR_OPERATION"
        || (state.activeOperation !== "PURCHASE" && state.activeOperation !== "MANUAL_ADD")
      ) {
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "AWAIT_FULL_NUMBER",
        selectionMode: "PHONE_FULL",
        selectedCustomerId: null,
        searchQuery: null,
        searchPage: 0,
        payload: { token: nextToken }
      });
      await display(
        context,
        target,
        fullNumberSearchPrompt(state.activeOperation),
        backCancelKeyboard(saved.payload.token, "s")
      );
      return;
    }

    if (destination === "u" || destination === "c") {
      if (
        state.activeOperation !== "ADD_CUSTOMER"
        || !["AWAIT_ADD_CUSTOMER_IDENTITY", "CONFIRM_ADD_CUSTOMER"].includes(state.currentStep)
      ) {
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "SELECT_ADD_CUSTOMER_IDENTITY",
        selectionMode: null,
        selectedCustomerId: null,
        searchQuery: null,
        searchPage: 0,
        payload: { token: nextToken }
      });
      await display(
        context,
        target,
        `${BRAND}\n\n➕ <b>Add New Customer</b>\n\nChoose the customer's first identifier.`,
        addCustomerIdentityKeyboard(saved.payload.token)
      );
      return;
    }

    if (destination === "i") {
      if (
        state.activeOperation !== "MANAGE_CUSTOMER"
        || state.selectedCustomerId === null
        || !["MANAGE_CUSTOMER", "AWAIT_IDENTITY_VALUE", "CONFIRM_IDENTITY_CHANGE", "CONFIRM_IDENTITY_REMOVE", "CONFIRM_CUSTOMER_MERGE", "CONFIRM_CUSTOMER_SPLIT"].includes(state.currentStep)
      ) {
        await stale(context, target);
        return;
      }
      const customer = await context.customers.findById(state.selectedCustomerId);
      if (customer === null) {
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "MANAGE_CUSTOMER",
        payload: { token: nextToken }
      });
      const panel = await customerManagementPanel(context,customer,saved.payload.token);
      await display(context,target,panel.text,panel.keyboard);
      return;
    }

    if (destination === "n") {
      if (
        state.activeOperation !== "MANUAL_ADD"
        || state.currentStep !== "CONFIRM_MANUAL_ADD"
        || state.selectedCustomerId === null
        || state.payload.pointUnits === undefined
        || state.payload.expectedBalanceUnits === undefined
      ) {
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "AWAIT_NOTE",
        payload: {
          token: nextToken,
          pointUnits: state.payload.pointUnits,
          expectedBalanceUnits: state.payload.expectedBalanceUnits
        }
      });
      await display(
        context,
        target,
        `${BRAND}\n\nEnter an optional note (maximum 500 characters), or tap Skip Note.`,
        skipNoteKeyboard(saved.payload.token)
      );
      return;
    }

    const amountStepMatches =
      (state.activeOperation === "PURCHASE" && state.currentStep === "CONFIRM_PURCHASE")
      || (state.activeOperation === "REDEEM" && state.currentStep === "CONFIRM_REDEEM")
      || (state.activeOperation === "MANUAL_ADD" && state.currentStep === "AWAIT_NOTE");
    if (!amountStepMatches || state.selectedCustomerId === null) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) {
      await stale(context, target);
      return;
    }
    await promptAfterSelection(
      context,
      { ...state, payload: { token: nextToken } },
      customer,
      chatId,
      target
    );
    return;
  }

  match = /^mode:([sfwte]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    if (
      state === null
      || ![
        "SELECT_MODE",
        "SHOW_RESULTS",
        "AWAIT_FULL_NUMBER",
        "CONFIRM_CREATE_FOR_OPERATION"
      ].includes(state.currentStep)
    ) return;
    if (
      state.activeOperation === "ADD_CUSTOMER"
      || state.activeOperation === "EXPORT"
      || state.activeOperation === "LEADERBOARD"
    ) {
      await stale(context, target);
      return;
    }
    const mode = match[1] === "s"
      ? "PHONE_SUFFIX"
      : match[1] === "f"
        ? "PHONE_FULL"
        : match[1] === "w"
          ? "WHATSAPP_USERNAME"
          : match[1] === "e" ? "EMAIL" : "TELEGRAM_USERNAME";
    const suffix = mode === "PHONE_SUFFIX";
    const saved = await context.states.save({
      ...state,
      currentStep: suffix ? "AWAIT_SEARCH" : "AWAIT_FULL_NUMBER",
      selectionMode: mode,
      selectedCustomerId: null,
      searchQuery: null,
      searchPage: 0,
      payload: { token: newStateToken() }
    });
    await display(
      context,
      target,
      suffix
        ? suffixSearchPrompt(state.activeOperation)
        : mode === "PHONE_FULL"
          ? fullNumberSearchPrompt(state.activeOperation)
          : usernameSearchPrompt(state.activeOperation, mode),
      backCancelKeyboard(saved.payload.token, "s")
    );
    return;
  }

  match = /^again:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (
      state === null
      || state.activeOperation === "ADD_CUSTOMER"
      || state.activeOperation === "EXPORT"
      || state.activeOperation === "LEADERBOARD"
    ) return;
    const selectionMode = state.selectionMode ?? "PHONE_SUFFIX";
    const suffix = selectionMode === "PHONE_SUFFIX";
    const saved = await context.states.save({
      ...state,
      currentStep: suffix ? "AWAIT_SEARCH" : "AWAIT_FULL_NUMBER",
      selectionMode,
      selectedCustomerId: null,
      searchQuery: null,
      searchPage: 0,
      payload: { token: newStateToken() }
    });
    await display(
      context,
      target,
      suffix
        ? suffixSearchPrompt(state.activeOperation)
        : selectionMode === "PHONE_FULL"
          ? fullNumberSearchPrompt(state.activeOperation)
          : usernameSearchPrompt(state.activeOperation, selectionMode),
      backCancelKeyboard(saved.payload.token, "s")
    );
    return;
  }

  match = /^pg:([A-Za-z0-9_-]{6,16}):(\d{1,6})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    const page = Number(match[2]);
    if (state === null || state.currentStep !== "SHOW_RESULTS" || !Number.isSafeInteger(page)) {
      await stale(context, target);
      return;
    }
    await showSearchResults(context, state, chatId, page, target);
    return;
  }

  match = /^sel:([A-Za-z0-9_-]{6,16}):(\d{1,15})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    const id = Number(match[2]);
    if (state === null || state.currentStep !== "SHOW_RESULTS" || !Number.isSafeInteger(id)) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(id);
    if (customer === null || !selectMatchesCurrentSearch(state, customer.whatsappNumber)) {
      await stale(context, target);
      return;
    }
    await promptAfterSelection(context, state, customer, chatId, target);
    return;
  }

  match = /^create:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1], true);
    if (
      state === null
      || state.currentStep !== "CONFIRM_CREATE_FOR_OPERATION"
      || (state.activeOperation !== "PURCHASE" && state.activeOperation !== "MANUAL_ADD")
    ) {
      await stale(context, target);
      return;
    }
    const pendingType = state.payload.pendingIdentifierType
      ?? (state.payload.pendingPhone === undefined ? undefined : "WHATSAPP_PHONE");
    const pendingValue = state.payload.pendingIdentifierValue ?? state.payload.pendingPhone;
    if (pendingType === undefined || pendingValue === undefined) {
      await stale(context, target);
      return;
    }
    const identifier = identifierFromStoredValue(pendingType, pendingValue);
    const created = await context.customers.createZeroBalance(identifier, updateId, new Date().toISOString());
    await promptAfterSelection(context, state, created.customer, chatId, target);
    return;
  }

  match = /^another:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (state === null || state.activeOperation !== "ADD_CUSTOMER") return;
    const saved = await context.states.save({
      ...state,
      currentStep: "SELECT_ADD_CUSTOMER_IDENTITY",
      selectedCustomerId: null,
      payload: { token: newStateToken() }
    });
    await display(
      context,
      target,
      `${BRAND}\n\n➕ <b>Add New Customer</b>\n\nChoose the customer's first identifier.`,
      addCustomerIdentityKeyboard(saved.payload.token)
    );
    return;
  }

  match = /^newid:([pwte]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    const type = identifierTypeFromCode(match[1]);
    if (
      state === null
      || type === null
      || state.activeOperation !== "ADD_CUSTOMER"
      || state.currentStep !== "SELECT_ADD_CUSTOMER_IDENTITY"
    ) {
      await stale(context, target);
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "AWAIT_ADD_CUSTOMER_IDENTITY",
      payload: { token: newStateToken(), pendingIdentifierType: type }
    });
    await display(
      context,
      target,
      identifierInputPrompt(type, true),
      backCancelKeyboard(saved.payload.token, "c", "⬅️ Back to Identifier Types")
    );
    return;
  }

  match = /^idlink:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (!state || state.activeOperation !== "MANAGE_CUSTOMER" || state.currentStep !== "MANAGE_CUSTOMER"
      || !state.selectedCustomerId || adminId !== context.config.adminTelegramId || String(chatId) !== adminId) {
      await stale(context, target);
      return;
    }
    const client = context.config.linkClient;
    const saved = await context.states.save({...state, payload:{...state.payload, token:newStateToken()}});
    const back = backCancelKeyboard(saved.payload.token, "i", "⬅️ Back to Identity Management");
    if (!client) {
      await display(context, target, `${BRAND}\n\nLinking is unavailable. Enable the API and configure a linking client.`, back);
      return;
    }
    const code = crypto.randomUUID();
    // Empty subject is reserved for admin-issued codes claimed by the first authenticated account.
    const issued = await context.db.prepare(`INSERT INTO reward_codes
      SELECT ?,?,'',id,unixepoch()+600 FROM customers
      WHERE id=? AND is_test=0 AND NOT EXISTS(SELECT 1 FROM reward_links WHERE client=? AND customer_id=customers.id)
      AND EXISTS(SELECT 1 FROM conversation_states WHERE administrator_telegram_id=? AND selected_customer_id=customers.id
        AND current_step='MANAGE_CUSTOMER' AND updated_at_utc=? AND json_extract(payload_json,'$.token')=?
        AND expires_at_utc>?)
      ON CONFLICT(client,customer_id) DO UPDATE SET digest=excluded.digest,subject='',expires=excluded.expires`)
      .bind(await hash(code),client,state.selectedCustomerId,client,adminId,saved.updatedAtUtc,
        saved.payload.token,new Date().toISOString()).run();
    const heading = `${BRAND}\n\n🔗 Customer #${state.selectedCustomerId} · ${escapeHtml(client)}`;
    await display(context, target, issued.meta.changes === 1
      ? `${heading}\n\n<code>${code}</code>\n\nSingle use · Expires in 10 minutes. Previous codes are invalid.\nSend only to the verified owner through their existing contact channel.`
      : `${heading}\n\nAlready linked or unavailable. No code issued.`, back);
    return;
  }

  match = /^idedit:([pwte]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    const type = identifierTypeFromCode(match[1]);
    if (
      state === null
      || type === null
      || state.activeOperation !== "MANAGE_CUSTOMER"
      || state.currentStep !== "MANAGE_CUSTOMER"
      || state.selectedCustomerId === null
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) {
      await stale(context, target);
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "AWAIT_IDENTITY_VALUE",
      payload: { token: newStateToken(), pendingIdentifierType: type }
    });
    const current = customerIdentifierValue(customer, type);
    await display(
      context,
      target,
      `${identifierInputPrompt(type, false)}\n\nCurrent Value: ${current === null ? "None" : escapeHtml(identifierDisplayValue(type, current))}`,
      backCancelKeyboard(saved.payload.token, "i", "⬅️ Back to Identity Management")
    );
    return;
  }

  match = /^idremove:([pwte]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    const type = identifierTypeFromCode(match[1]);
    if (
      state === null
      || type === null
      || state.activeOperation !== "MANAGE_CUSTOMER"
      || state.currentStep !== "MANAGE_CUSTOMER"
      || state.selectedCustomerId === null
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) {
      await stale(context, target);
      return;
    }
    const current = customerIdentifierValue(customer, type);
    if (current === null) {
      await stale(context, target);
      return;
    }
    const identifierCount = [customer.whatsappNumber, customer.whatsappUsername, customer.telegramUsername, customer.email ?? null]
      .filter((value) => value !== null).length;
    if (identifierCount === 1) {
      await display(
        context,
        target,
        `${BRAND}\n\n⚠️ A customer's final identifier cannot be removed. Add another identifier first.\n\n${manageCustomerMessage(customer).replace(`${BRAND}\n\n`, "")}`,
        manageCustomerKeyboard(customer, state.payload.token)
      );
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "CONFIRM_IDENTITY_REMOVE",
      payload: {
        token: newStateToken(),
        pendingIdentifierType: type,
        expectedIdentifierValue: current
      }
    });
    await display(
      context,
      target,
      identityRemoveConfirmationMessage(customer, type),
      identityRemoveConfirmKeyboard(saved.payload.token)
    );
    return;
  }

  match = /^idsplit(confirm)?:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2], true);
    if (state === null) return;
    const confirming = match[1] === "confirm";
    if (state.activeOperation !== "MANAGE_CUSTOMER" || state.selectedCustomerId === null
      || state.currentStep !== (confirming ? "CONFIRM_CUSTOMER_SPLIT" : "MANAGE_CUSTOMER")) {
      await stale(context, target);
      return;
    }
    try {
      if (confirming) {
        const result = await new CustomerSplitRepository(context.db).split(state, updateId);
        await display(context, target, customerSplitSuccessMessage(result.erasedPointUnits, result.accountCount), dashboardKeyboard());
        await context.states.clearIfCurrent(state);
      } else {
        const customer = await context.customers.findById(state.selectedCustomerId);
        if (customer === null) {
          await stale(context, target);
          return;
        }
        const count = customerSplitAccountCount(customer);
        const saved = await context.states.save({ ...state, currentStep: "CONFIRM_CUSTOMER_SPLIT",
          payload: { token: newStateToken(), splitFingerprint: await customerMergeFingerprint(customer) } });
        await display(context, target, customerSplitConfirmationMessage(customer, count),
          customerSplitConfirmKeyboard(saved.payload.token));
      }
    } catch (error: unknown) {
      if (!(error instanceof DomainError)) throw error;
      const active = (await context.states.get(adminId)).state;
      if (active?.updatedAtUtc !== state.updatedAtUtc || active.operationStartedUpdateId !== state.operationStartedUpdateId) {
        await stale(context, target);
        return;
      }
      const customer = await context.customers.findById(state.selectedCustomerId);
      if (customer === null) {
        await context.states.clearIfCurrent(state);
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({ ...state, currentStep: "MANAGE_CUSTOMER", payload: { token: newStateToken() } });
      await display(context, target,
        `${BRAND}\n\n${escapeHtml(error.message)}\n\nNo accounts were split or reset.\n\n${manageCustomerMessage(customer).replace(`${BRAND}\n\n`, "")}`,
        manageCustomerKeyboard(customer, saved.payload.token));
    }
    return;
  }

  match = /^idmerge:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1], true);
    if (state === null) return;
    if (state.activeOperation !== "MANAGE_CUSTOMER" || state.currentStep !== "CONFIRM_CUSTOMER_MERGE"
      || state.selectedCustomerId === null) {
      await stale(context, target);
      return;
    }
    try {
      const result = await new CustomerMergeRepository(context.db).merge(state, updateId);
      await display(context, target, customerMergeSuccessMessage(result.customer, result.mergedBalanceUnits), dashboardKeyboard());
      await context.states.clearIfCurrent(state);
    } catch (error: unknown) {
      if (!(error instanceof DomainError)) throw error;
      const customer = await context.customers.findById(state.selectedCustomerId);
      const current = (await context.states.get(adminId)).state;
      if (current?.updatedAtUtc !== state.updatedAtUtc || current.operationStartedUpdateId !== state.operationStartedUpdateId) {
        await stale(context, target);
        return;
      }
      if (customer === null) {
        await context.states.clearIfCurrent(state);
        await stale(context, target);
        return;
      }
      const saved = await context.states.save({ ...state, currentStep: "MANAGE_CUSTOMER", payload: { token: newStateToken() } });
      await display(context, target,
        `${BRAND}\n\n${escapeHtml(error.message)}\n\nNo records were merged or changed.\n\n${manageCustomerMessage(customer).replace(`${BRAND}\n\n`, "")}`,
        manageCustomerKeyboard(customer, saved.payload.token));
    }
    return;
  }

  match = /^id(confirm|removeconfirm):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2], true);
    const removing = match[1] === "removeconfirm";
    const pendingIdentifierValue = state?.payload.pendingIdentifierValue;
    if (
      state === null
      || state.activeOperation !== "MANAGE_CUSTOMER"
      || state.currentStep !== (removing ? "CONFIRM_IDENTITY_REMOVE" : "CONFIRM_IDENTITY_CHANGE")
      || state.selectedCustomerId === null
      || state.payload.pendingIdentifierType === undefined
      || state.payload.expectedIdentifierValue === undefined
      || (!removing && pendingIdentifierValue === undefined)
    ) {
      await stale(context, target);
      return;
    }
    const type = state.payload.pendingIdentifierType;
    let nextIdentifier: CustomerIdentifierInput | null = null;
    if (!removing) {
      if (pendingIdentifierValue === undefined) {
        await stale(context, target);
        return;
      }
      nextIdentifier = identifierFromStoredValue(type, pendingIdentifierValue);
    }
    try {
      const result = await context.customers.changeIdentifier(
        state.selectedCustomerId,
        type,
        state.payload.expectedIdentifierValue,
        nextIdentifier,
        new Date().toISOString(),
        state
      );
      await display(
        context,
        target,
        identityChangeSuccessMessage(result.customer, type, removing, result.duplicate),
        dashboardKeyboard()
      );
      await context.states.clearIfCurrent(state);
    } catch (error: unknown) {
      if (!(error instanceof DomainError) || !["IDENTIFIER_CONFLICT", "IDENTIFIER_STALE", "LAST_IDENTIFIER"].includes(error.code)) {
        throw error;
      }
      const customer = await context.customers.findById(state.selectedCustomerId);
      const active = (await context.states.get(adminId)).state;
      if (active?.updatedAtUtc !== state.updatedAtUtc || active.operationStartedUpdateId !== state.operationStartedUpdateId) {
        await stale(context, target);
        return;
      }
      if (customer === null) {
        await context.states.clearIfCurrent(state);
        await display(context, target, `${BRAND}\n\n${identityFailureMessage(error)}`, dashboardKeyboard());
        return;
      }
      const saved = await context.states.save({
        ...state,
        currentStep: "MANAGE_CUSTOMER",
        payload: { token: newStateToken() }
      });
      await display(
        context,
        target,
        `${BRAND}\n\n${identityFailureMessage(error)}\n\n${manageCustomerMessage(customer).replace(`${BRAND}\n\n`, "")}`,
        manageCustomerKeyboard(customer, saved.payload.token)
      );
    }
    return;
  }

  match = /^skip:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (
      state === null
      || state.currentStep !== "AWAIT_NOTE"
      || state.activeOperation !== "MANUAL_ADD"
      || state.selectedCustomerId === null
      || state.payload.pointUnits === undefined
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) {
      await stale(context, target);
      return;
    }
    const payloadWithoutNote = {
      token: state.payload.token,
      pointUnits: state.payload.pointUnits,
      ...(state.payload.expectedBalanceUnits === undefined
        ? {}
        : { expectedBalanceUnits: state.payload.expectedBalanceUnits })
    };
    const saved = await context.states.save({
      ...state,
      currentStep: "CONFIRM_MANUAL_ADD",
      payload: payloadWithoutNote
    });
    await display(
      context,
      target,
      pointConfirmation(customer, "MANUAL_ADD", state.payload.pointUnits, null),
      confirmKeyboard(saved.payload.token, "✅ Confirm Point Addition", "n")
    );
    return;
  }

  match = /^redeemall:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (state === null) return;
    if (
      state.activeOperation !== "REDEEM"
      || state.currentStep !== "AWAIT_POINT_AMOUNT"
      || state.selectedCustomerId === null
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) {
      await stale(context, target);
      return;
    }
    if (customer.pointBalanceUnits === 0) {
      await display(
        context,
        target,
        `${BRAND}\n\n⚠️ This customer has no points available to redeem.`,
        backCancelKeyboard(state.payload.token, "s", "⬅️ Back to Customer Search")
      );
      return;
    }
    const saved = await context.states.save({
      ...state,
      currentStep: "CONFIRM_REDEEM",
      payload: {
        token: state.payload.token,
        pointUnits: customer.pointBalanceUnits,
        expectedBalanceUnits: customer.pointBalanceUnits
      }
    });
    await display(
      context,
      target,
      pointConfirmation(customer, "REDEEM", customer.pointBalanceUnits, null),
      confirmKeyboard(saved.payload.token, "✅ Confirm Redemption", "a")
    );
    return;
  }

  match = /^confirm:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1], true);
    if (state === null) return;
    if (state.currentStep === "CONFIRM_ADD_CUSTOMER") {
      const pendingType = state.payload.pendingIdentifierType
        ?? (state.payload.pendingPhone === undefined ? undefined : "WHATSAPP_PHONE");
      const pendingValue = state.payload.pendingIdentifierValue ?? state.payload.pendingPhone;
      if (pendingType === undefined || pendingValue === undefined) {
        await stale(context, target);
        return;
      }
      const identifier = identifierFromStoredValue(pendingType, pendingValue);
      const result = await context.customers.createZeroBalance(identifier, updateId, new Date().toISOString());
      await display(context, target, addCustomerSuccessMessage(result.customer));
      await context.states.clearIfCurrent(state);
      return;
    }
    await confirmMutation(context, state, target, updateId);
    return;
  }

  match = /^hist:([A-Za-z0-9_-]{6,16}):(\d{1,6})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    const page = Number(match[2]);
    if (
      state === null
      || state.currentStep !== "SHOW_HISTORY"
      || state.selectedCustomerId === null
      || !Number.isSafeInteger(page)
    ) {
      await stale(context, target);
      return;
    }
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) return stale(context, target);
    await showHistory(context, state, customer, chatId, page, target);
    return;
  }

  match = /^actions:([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1]);
    if (state === null || state.selectedCustomerId === null) return stale(context, target);
    await display(
      context,
      target,
      `${BRAND}\n\nSelect a customer action:`,
      customerActionsKeyboard(state.payload.token)
    );
    return;
  }

  match = /^act:([PMRBHU]):([A-Za-z0-9_-]{6,16})$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[2]);
    const operation = operationFromCode(match[1]);
    if (state === null || operation === null || state.selectedCustomerId === null) return stale(context, target);
    const customer = await context.customers.findById(state.selectedCustomerId);
    if (customer === null) return stale(context, target);
    const next: ConversationState = {
      ...state,
      operationStartedUpdateId: updateId,
      activeOperation: operation,
      currentStep: "SELECT_MODE",
      searchQuery: null,
      searchPage: 0,
      payload: { token: newStateToken() }
    };
    await context.states.save(next);
    await promptAfterSelection(context, next, customer, chatId, target);
    return;
  }

  match = /^export:([A-Za-z0-9_-]{6,16}):([cta])$/.exec(data);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    const state = await stateForToken(context, adminId, target, match[1], true);
    if (state === null) return;
    await handleExport(context, state, target, updateId, match[2]);
    return;
  }

  await display(
    context,
    target,
    `${BRAND}\n\n⚠️ This button is malformed or no longer supported. Use /restart or /cancel.`
  );
};
