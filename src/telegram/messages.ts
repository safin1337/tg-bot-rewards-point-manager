import {
  APP_CONFIG,
  deriveAppConfiguration,
  type AppConfiguration
} from "../config/app-config";
import { formatPointUnitsForDisplay } from "../domain/points";
import {
  customerIdentifierValue,
  customerPrimaryLabel,
  identifierDisplayValue,
  identifierTypeLabel,
  type CustomerIdentifierInput,
  type CustomerIdentifierType
} from "../domain/customer-identity";
import { formatLeaderboardPointUnits, type LeaderboardPeriod } from "../domain/leaderboard";
import { roundRewardBdt } from "../domain/rewards";
import type {
  Customer,
  DashboardSummary,
  LeaderboardEntry,
  LeaderboardPeriodType,
  Operation,
  RewardTransaction
} from "../types/models";
import { formatPurchaseAmountBdt } from "../utils/bdt";
import { escapeHtml } from "../utils/html";
import { formatDhakaDateTime } from "../utils/time";

export interface TelegramBranding {
  brandNameHtml: string;
  headingHtml: string;
  whatsappShareHeadingHtml: string;
  taglinesHtml: string;
}

export const telegramBrandingFromConfig = (config: AppConfiguration): TelegramBranding => {
  const runtime = deriveAppConfiguration(config);
  return {
    brandNameHtml: escapeHtml(runtime.brand.name),
    headingHtml: `🏆 <b>${escapeHtml(runtime.brand.fullHeading)}</b>`,
    whatsappShareHeadingHtml: `*🏆 ${escapeHtml(runtime.brand.fullHeading)}*`,
    taglinesHtml: runtime.brand.taglines.map((tagline) => `&gt; ${escapeHtml(tagline)}`).join("\n")
  };
};

const TELEGRAM_BRANDING = telegramBrandingFromConfig(APP_CONFIG);

export const BRAND_NAME_HTML = TELEGRAM_BRANDING.brandNameHtml;
export const BRAND = TELEGRAM_BRANDING.headingHtml;
export const WHATSAPP_SHARE_BRAND = TELEGRAM_BRANDING.whatsappShareHeadingHtml;
export const TAGLINES = TELEGRAM_BRANDING.taglinesHtml;

export const dashboardMessage = (summary: DashboardSummary): string =>
  `${BRAND}\n\nWelcome to the ${BRAND_NAME_HTML} rewards management dashboard.\n\n📊 <b>Business Overview</b>\nRegistered customers: ${summary.customerCount}\nCurrent customer points: ${formatPointUnitsForDisplay(summary.currentPointUnits)} points\nEstimated current reward value: BDT ${roundRewardBdt(summary.currentPointUnits)}\n\n🎁 <b>Lifetime Redemptions</b>\nTotal redemptions: ${summary.lifetimeRedemptionCount}\nTotal redeemed points: ${formatPointUnitsForDisplay(summary.lifetimeRedeemedPointUnits)} points\nEstimated redeemed value: BDT ${roundRewardBdt(summary.lifetimeRedeemedPointUnits)}`;

export const toolsMenuMessage = (): string =>
  `${BRAND}\n\n⚙️ <b>More Tools</b>\n\nChoose a management tool:`;

export const unsupportedNonTextMessage = (): string =>
  `${BRAND}\n\n⚠️ Images and other non-text messages are not supported. Please send text, use the available buttons, or use /cancel.`;

export const quickBuyPromptMessage = (): string => `${BRAND}

⚡ <b>Quick Buy</b>

Send the customer's WhatsApp number on the first line and the positive whole-number purchase amount on the next line.

Example:
<code>017776-22294
2950</code>

The purchase will be recorded immediately without a confirmation screen.`;

export const quickBuyInvalidInputMessage = (): string => `⚠️ Invalid input.
Send the WhatsApp number on first line and
purchase amount on the next line.

No customer was created and no points were assigned.`;

type CustomerSelectionOperation = Exclude<Operation, "ADD_CUSTOMER" | "EXPORT" | "LEADERBOARD">;

const CUSTOMER_SELECTION_OPERATIONS = {
  PURCHASE: { emoji: "🛍️", label: "Record Purchase" },
  MANUAL_ADD: { emoji: "➕", label: "Add Points Manually" },
  REDEEM: { emoji: "🎁", label: "Redeem Points" },
  BALANCE: { emoji: "💰", label: "Check Balance" },
  HISTORY: { emoji: "📜", label: "Customer History" },
  MANAGE_CUSTOMER: { emoji: "🪪", label: "Manage Customer Identities" },
  MANAGE_TEST_ACCOUNT: { emoji: "🧪", label: "Manage Test Accounts" }
} satisfies Readonly<Record<CustomerSelectionOperation, { emoji: string; label: string }>>;

const customerSelectionHeading = (operation: CustomerSelectionOperation): string => {
  const details = CUSTOMER_SELECTION_OPERATIONS[operation];
  return `${details.emoji} <b>${details.label}</b>`;
};

type CustomerInfo = Pick<
  Customer,
  "whatsappNumber" | "whatsappUsername" | "telegramUsername" | "email"
> & { isTest?: boolean };

export const customerInfoBlock = (customer: CustomerInfo): string => {
  const lines = [
    ...(customer.whatsappNumber === null
      ? []
      : [`WhatsApp Number: ${escapeHtml(customer.whatsappNumber)}`]),
    ...(customer.whatsappUsername === null
      ? []
      : [`WhatsApp Username: ${escapeHtml(`@${customer.whatsappUsername}`)}`]),
    ...(customer.telegramUsername === null
      ? []
      : [`Telegram Username: ${escapeHtml(`@${customer.telegramUsername}`)}`])
  ];
  if (customer.email) lines.push("Email: " + escapeHtml(customer.email));
  if (lines.length === 0) throw new Error("Customer has no identifier.");
  return [
    ...(customer.isTest === true ? ["🧪 Test Account"] : []),
    "Customer Info:",
    ...lines
  ].join("\n");
};

const whatsappMonospaceLines = (lines: readonly string[]): string =>
  lines.map((line) => `\`${line}\``).join("\n");

const customerInfoFromIdentifier = (identifier: CustomerIdentifierInput): string => {
  switch (identifier.type) {
    case "EMAIL": return customerInfoBlock({whatsappNumber:null,whatsappUsername:null,telegramUsername:null,email:identifier.email});
    case "WHATSAPP_PHONE":
      return customerInfoBlock({
        whatsappNumber: identifier.phone.normalized,
        whatsappUsername: null,
        telegramUsername: null
      });
    case "WHATSAPP_USERNAME":
      return customerInfoBlock({
        whatsappNumber: null,
        whatsappUsername: identifier.username.display,
        telegramUsername: null
      });
    case "TELEGRAM_USERNAME":
      return customerInfoBlock({
        whatsappNumber: null,
        whatsappUsername: null,
        telegramUsername: identifier.username.display
      });
  }
};

export const selectionMessage = (operation: CustomerSelectionOperation): string =>
  `${BRAND}\n\n${customerSelectionHeading(operation)}\n\nSelect a customer:`;

const selectedOperationMessage = (
  operation: CustomerSelectionOperation,
  prompt: string
): string => {
  const details = CUSTOMER_SELECTION_OPERATIONS[operation];
  return `Selected Operation: ${details.emoji} ${details.label}\n\n${prompt}`;
};

export const suffixSearchPrompt = (operation: CustomerSelectionOperation): string =>
  selectedOperationMessage(
    operation,
    "Enter the last 4 or 5 digits of the WhatsApp No.\nTelegram / WhatsApp Username are not accepted"
  );

export const identifierInputPromptText = (type: CustomerIdentifierType): string => {
  switch (type) {
    case "EMAIL": return "Enter the customer's email address:";
    case "WHATSAPP_PHONE":
      return "Enter the customer's WhatsApp number:\nSpaces and hyphen are accepted.";
    case "WHATSAPP_USERNAME":
      return "Enter the customer's WhatsApp username:";
    case "TELEGRAM_USERNAME":
      return "Enter the customer's Telegram username:";
  }
};

export const fullNumberSearchPrompt = (operation: CustomerSelectionOperation): string =>
  selectedOperationMessage(operation, identifierInputPromptText("WHATSAPP_PHONE"));

export const usernameSearchPrompt = (
  operation: CustomerSelectionOperation,
  type: "WHATSAPP_USERNAME" | "TELEGRAM_USERNAME" | "EMAIL"
): string => selectedOperationMessage(
  operation,
  identifierInputPromptText(type)
);

export const earningEntryPromptMessage = (
  customer: Customer,
  operation: "PURCHASE" | "MANUAL_ADD",
  latestTransaction: RewardTransaction | null
): string => {
  if (latestTransaction?.transactionType === "REDEEM") {
    throw new Error("Latest earning transaction cannot be a redemption.");
  }
  let latestDetails = "No Prior Data Found!";
  if (latestTransaction !== null) {
    const date = `<b>${escapeHtml(formatDhakaDateTime(latestTransaction.createdAtUtc))}</b>`;
    const points = `+${formatPointUnitsForDisplay(latestTransaction.pointsDeltaUnits)} points`;
    if (latestTransaction.transactionType === "PURCHASE") {
      if (latestTransaction.purchaseAmountBdt === null) {
        throw new Error("Latest purchase amount is missing.");
      }
      latestDetails = `${date}\nPURCHASE: ${points}\nPurchase Amount: BDT ${formatPurchaseAmountBdt(latestTransaction.purchaseAmountBdt)}`;
    } else {
      latestDetails = `${date}\nMANUAL_ADD: ${points}${latestTransaction.note === null
        ? ""
        : `\nReason: ${escapeHtml(latestTransaction.note)}`}`;
    }
  }
  const instruction = operation === "PURCHASE"
    ? "Enter the purchase amount in BDT."
    : "Enter the number of points you want to add.";
  return `✅ <b>Taking entry for ${escapeHtml(customerPrimaryLabel(customer))}</b>\n\nLatest Transaction:\n${latestDetails}\n\n${instruction}`;
};

const gcd = (left: bigint, right: bigint): bigint => {
  let a = left;
  let b = right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
};

const exactDecimalOrFraction = (numerator: number, denominator: number): string => {
  const divisor = gcd(BigInt(numerator), BigInt(denominator));
  const reducedNumerator = BigInt(numerator) / divisor;
  const reducedDenominator = BigInt(denominator) / divisor;
  let remainder = reducedDenominator;
  let twos = 0;
  let fives = 0;
  while (remainder % 2n === 0n) {
    twos += 1;
    remainder /= 2n;
  }
  while (remainder % 5n === 0n) {
    fives += 1;
    remainder /= 5n;
  }
  if (remainder !== 1n) return `${reducedNumerator}/${reducedDenominator}`;
  const scale = Math.max(twos, fives);
  const scaled = reducedNumerator * (10n ** BigInt(scale)) / reducedDenominator;
  if (scale === 0) return String(scaled);
  const digits = String(scaled).padStart(scale + 1, "0");
  const decimal = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return decimal.replace(/0+$/, "").replace(/\.$/, "");
};

export const helpMessageFromConfig = (config: AppConfiguration): string => {
  const runtime = deriveAppConfiguration(config);
  const branding = telegramBrandingFromConfig(config);
  const earning = runtime.rewards.earning;
  const formatBdt = (value: number): string => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const earningHelp = earning.mode === "flat"
    ? `enter a positive whole-number BDT amount; every BDT ${earning.flat.spendBdt} earns ${earning.flat.earnPoints} ${earning.flat.earnPoints === 1 ? "point" : "points"}`
    : `enter a positive whole-number BDT amount; whole-order brackets apply (${earning.bracketed.brackets
      .map((bracket, index) => {
        const previousMax = index === 0
          ? 0
          : earning.bracketed.brackets[index - 1]?.maxPurchaseBdt ?? 0;
        const range = bracket.maxPurchaseBdt === null
          ? `BDT ${formatBdt(previousMax + 1)} and above`
          : `BDT ${formatBdt(previousMax + 1)}-${formatBdt(bracket.maxPurchaseBdt)}`;
        return `${range}: every BDT ${bracket.spendBdt} earns ${bracket.earnPoints} ${bracket.earnPoints === 1 ? "point" : "points"}`;
      })
      .join("; ")}); point-floor protection is ${earning.bracketed.pointFloorProtection ? "enabled" : "disabled"}`;
  const redemptionPointLabel = runtime.rewards.redemption.points === 1 ? "point" : "points";
  const redemptionVerb = runtime.rewards.redemption.points === 1 ? "equals" : "equal";
  const valuePerPoint = exactDecimalOrFraction(
    runtime.rewards.redemption.valueBdt,
    runtime.rewards.redemption.points
  );
  return `${branding.headingHtml}

<b>Help</b>

• /addcustomer — register a zero-point customer.
• /managecustomer — add, change, or remove a customer's current identifiers.
• /tools — open identity, test-account, manual-points, export, and help tools.
• /testaccounts — open test-account management directly.
• Test-account behavior is controlled by the documented APP_CONFIG analytics switches.
• For purchase, points, redemption, balance, history, or customer management, search by WhatsApp phone, WhatsApp username, Telegram username, or email.
• Phone search accepts exactly the final 4 or 5 digits or a complete number; username and email search is exact and case-insensitive.
• Spaces and supported hyphens are accepted in complete phone numbers.
• /purchase — ${earningHelp}. Any fractional points resulting from the calculation are retained and rounded half-up to four decimal places before storage.
• /quickbuy — immediately record a purchase from exactly two lines: a complete WhatsApp number first, then a positive whole-number BDT amount. It creates a normal zero-point phone customer when no exact phone match exists and does not accept usernames.
• /addpoints — add a positive value with up to four decimal places and an optional note.
• /redeem — enter a positive value with up to four decimal places, or use Redeem All Points to select the exact stored balance; confirmation is still required.
• Telegram point amounts display with two decimals using standard half-up rounding.
• Stored point units retain exact precision: 1 point = 10,000 point units.
• ${runtime.rewards.redemption.points} ${redemptionPointLabel} ${redemptionVerb} BDT ${runtime.rewards.redemption.valueBdt} reward value. Equivalently, 1 point equals BDT ${valuePerPoint}.
• Displayed BDT reward values are rounded half-up using the existing reward rule.
• /balance — show the latest points and rounded reward value.
• /history — show newest transactions first.
• /export — send customer and/or transaction CSV files.
• /leaderboard — view weekly/monthly gross earned points or reset the current period.
• /help — show these instructions.
• /cancel — cancel the active operation.
• /restart — restart the active operation from its first step.`;
};

export const helpMessage = (): string => helpMessageFromConfig(APP_CONFIG);

export const leaderboardMenuMessage = (): string => `${BRAND}

🏅 <b>Leaderboard</b>

Choose a weekly or monthly view, or reset the current period.`;

export const leaderboardMessage = (
  period: LeaderboardPeriod,
  entries: readonly LeaderboardEntry[]
): string => {
  const title = period.type === "WEEK" ? "Weekly" : "Monthly";
  const lines = entries.length === 0
    ? ["No qualifying points have been earned in this period."]
    : entries.map((entry, index) => {
      const rank = index + 1;
      const ordinal = rank === 1 ? "1st" : rank === 2 ? "2nd" : rank === 3 ? "3rd" : `${rank}th`;
      const identityCount = [
        entry.whatsappNumber,
        entry.whatsappUsername,
        entry.telegramUsername, entry.email ?? null
      ].filter((value) => value !== null).length;
      const identity = entry.whatsappNumber
        ?? (entry.whatsappUsername === null ? null : `WA @${entry.whatsappUsername}`)
        ?? (entry.telegramUsername === null ? null : `TG @${entry.telegramUsername}`) ?? entry.email ?? null;
      if (identity === null && entry.webOnly) {
        return `${ordinal} · Web customer #${entry.customerId} — ${formatLeaderboardPointUnits(entry.earnedPointUnits)} pts`;
      }
      if (identity === null || identityCount === 0) throw new Error("Customer has no identifier.");
      const additionalAliases = identityCount - 1;
      const aliasLabel = additionalAliases === 0
        ? ""
        : ` (+${additionalAliases} ${additionalAliases === 1 ? "alias" : "aliases"})`;
      return `${ordinal} · ${escapeHtml(identity)} — ${formatLeaderboardPointUnits(entry.earnedPointUnits)} pts${aliasLabel}`;
    });
  return `🏆 <b>${BRAND_NAME_HTML} ${title} Leaderboard</b>
${escapeHtml(period.label)} — ${period.running ? "Running" : "Completed"}

${lines.join("\n")}`;
};

export const leaderboardResetConfirmationMessage = (
  type: LeaderboardPeriodType,
  periodLabel: string
): string => `${BRAND}

⚠️ <b>Reset Current ${type === "WEEK" ? "Weekly" : "Monthly"} Leaderboard?</b>

Period: ${escapeHtml(periodLabel)}

All points earned before this reset will be removed from the current ${type === "WEEK" ? "weekly" : "monthly"} ranking.
Customer balances and transaction history will not be changed.`;

export const leaderboardResetSuccessMessage = (
  type: LeaderboardPeriodType,
  periodLabel: string,
  duplicate: boolean
): string => `${BRAND}

${duplicate ? "ℹ️ This reset was already processed." : `✅ Current ${type === "WEEK" ? "weekly" : "monthly"} leaderboard reset successfully.`}

Period: ${escapeHtml(periodLabel)}
Customer balances and transaction history were not changed.`;

export const balanceMessage = (customer: Customer): string => `${WHATSAPP_SHARE_BRAND}

🔍 <b>Reward Point Balance</b>

${customerInfoBlock(customer)}

🎉 Congratulations!

Current reward balance: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Estimated reward value: BDT ${customer.roundedRewardBdt}

${TAGLINES}`;

export const purchaseSuccessMessage = (customer: Customer, amount: number, earned: number): string => `${WHATSAPP_SHARE_BRAND}

✅ Purchase Successfully Recorded
${whatsappMonospaceLines([
    ...customerInfoBlock(customer).split("\n"),
    `Purchase Amount: BDT ${formatPurchaseAmountBdt(amount)}`,
    `Points Earned: ${formatPointUnitsForDisplay(earned)} points`
  ])}

*🎉 Congratulations!*

Updated reward balance: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Estimated reward value: *BDT ${customer.roundedRewardBdt}*

${TAGLINES}`;

export const manualAddSuccessMessage = (customer: Customer, units: number, note: string | null): string => `${WHATSAPP_SHARE_BRAND}

✅ <b>Reward Points Successfully Added</b>

${customerInfoBlock(customer)}
Points Added: ${formatPointUnitsForDisplay(units)} points${note === null ? "" : `\nReason: ${escapeHtml(note)}`}

🎉 Congratulations!

Current reward balance: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Estimated reward value: BDT ${customer.roundedRewardBdt}

${TAGLINES}`;

export const redemptionSuccessMessage = (
  customer: Customer,
  redeemedUnits: number,
  redeemedRewardBdt: number
): string => `${WHATSAPP_SHARE_BRAND}

✅ <b>Reward Points Successfully Redeemed</b>

${customerInfoBlock(customer)}

Reward amount redeemed: ${formatPointUnitsForDisplay(redeemedUnits)} points
Equivalent reward value: BDT ${redeemedRewardBdt}

Your remaining reward balance: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Estimated remaining value: BDT ${customer.roundedRewardBdt}

${TAGLINES}`;

export const addCustomerSuccessMessage = (customer: Customer): string => `${BRAND}

✅ <b>Customer Successfully Added</b>

${customerInfoBlock(customer)}
Current Points: 0.00 points
Current Reward Value: ≈ BDT 0

This customer can now be found using any registered identifier.

`;

export const existingCustomerMessage = (customer: Customer): string => `${BRAND}

⚠️ This customer is already registered.

${customerInfoBlock(customer)}
Current Points: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Current Reward Value: ≈ BDT ${customer.roundedRewardBdt}`;

const transactionLabel = (transaction: RewardTransaction): string => {
  const signed = transaction.pointsDeltaUnits > 0
    ? `+${formatPointUnitsForDisplay(transaction.pointsDeltaUnits)}`
    : formatPointUnitsForDisplay(transaction.pointsDeltaUnits);
  return `${transaction.transactionType}: ${signed} points`;
};

export const historyMessage = (
  customer: Customer,
  transactions: readonly RewardTransaction[],
  page: number
): string => {
  const items = transactions.length === 0
    ? "No reward transactions have been recorded for this customer yet."
    : transactions.map((transaction) => {
      const details = [
        `<b>${escapeHtml(formatDhakaDateTime(transaction.createdAtUtc))}</b>`,
        transactionLabel(transaction),
        ...(transaction.purchaseAmountBdt === null
          ? []
          : [`Purchase Amount: BDT ${formatPurchaseAmountBdt(transaction.purchaseAmountBdt)}`]),
        `Balance Before: ${formatPointUnitsForDisplay(transaction.balanceBeforeUnits)} points`,
        `Balance After: ${formatPointUnitsForDisplay(transaction.balanceAfterUnits)} points`,
        `Reward Value After: ≈ BDT ${transaction.roundedRewardAfterBdt}`,
        ...(transaction.note === null ? [] : [`Note: ${escapeHtml(transaction.note)}`])
      ];
      return details.join("\n");
    }).join("\n\n");
  return `${BRAND}

📜 <b>Customer Reward History</b>

${customerInfoBlock(customer)}
Current Points: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Current Reward Value: ≈ BDT ${customer.roundedRewardBdt}
📄 Page: ${page + 1}/8

${items}

📄 Page: ${page + 1}/8`;
};

export const manageCustomerMessage = (customer: Customer): string => `${BRAND}

🪪 <b>Manage Customer Identities</b>

Customer ID: ${customer.id}

${customerInfoBlock(customer)}

Choose an identifier to add, change, or remove.`;

export const customerMergeConfirmationMessage = (
  target: Customer,
  source: Customer,
  mergedBalanceUnits: number
): string => `${BRAND}

<b>Confirm Customer Merge</b>

Keep Customer #${target.id}
${customerInfoBlock(target)}
Current Points: ${formatPointUnitsForDisplay(target.pointBalanceUnits)} points

Merge Customer #${source.id}
${customerInfoBlock(source)}
Current Points: ${formatPointUnitsForDisplay(source.pointBalanceUnits)} points

Combined Balance: ${formatPointUnitsForDisplay(mergedBalanceUnits)} points
Estimated reward value: BDT ${roundRewardBdt(mergedBalanceUnits)}

Confirm only if both records belong to the same person. Their identifiers and retained history will belong to Customer #${target.id}.

If these accounts are split later, all resulting accounts will start with zero points. Previous balances will not be restored.`;

export const customerSplitConfirmationMessage = (customer: Customer, accountCount: number): string => `${BRAND}

<b>Confirm Split and Reset Points</b>

Customer ID: ${customer.id}
${customerInfoBlock(customer)}
Points to Erase: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Resulting Accounts: ${accountCount}
Balance Per Account: 0.00 points

This will separate all associated identities and erase their current points and leaderboard earnings. Every resulting account will start with zero points. This cannot be undone.

Existing history stays with Customer #${customer.id}. Lifetime redemption totals stay unchanged.`;

export const customerSplitSuccessMessage = (erasedPointUnits: number, accountCount: number): string => `${BRAND}

<b>Customer Split and Points Reset</b>

Points Erased: ${formatPointUnitsForDisplay(erasedPointUnits)} points
Separate Accounts: ${accountCount}
Every resulting account started with 0.00 points.`;

export const customerMergeSuccessMessage = (customer: Customer, mergedBalanceUnits: number): string => `${BRAND}

<b>Customers Merged Successfully</b>

Customer ID: ${customer.id}
${customerInfoBlock(customer)}
Balance After Merge: ${formatPointUnitsForDisplay(mergedBalanceUnits)} points
Current reward balance: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points
Estimated reward value: BDT ${customer.roundedRewardBdt}`;

export const manageTestAccountMessage = (customer: Customer): string => `${BRAND}

🧪 <b>Manage Test Account</b>

Customer ID: ${customer.id}

${customerInfoBlock(customer)}
Account Type: ${customer.isTest ? "Test Account" : "Customer Account"}
Current Points: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points

${customer.isTest
    ? "Convert this test account to a customer account only after its point balance reaches zero."
    : "Mark this account as a test account to apply the configured analytics exclusions."}`;

export const testAccountConfirmationMessage = (
  customer: Customer,
  nextIsTest: boolean
): string => `${BRAND}

⚠️ <b>Confirm Account Type Change</b>

Customer ID: ${customer.id}

${customerInfoBlock(customer)}
Current Type: ${customer.isTest ? "Test Account" : "Customer Account"}
New Type: ${nextIsTest ? "Test Account" : "Customer Account"}

${nextIsTest
    ? "Configured test-account exclusions will apply immediately. Existing balances and transaction history will remain unchanged."
    : "Only future eligible activity will count as normal customer activity. Existing test activity will not be backfilled."}`;

export const testAccountChangeSuccessMessage = (
  customer: Customer,
  duplicate: boolean
): string => `${BRAND}

${duplicate ? "ℹ️ This account type change was already processed." : "✅ Account type updated successfully."}

${customerInfoBlock(customer)}
Account Type: ${customer.isTest ? "Test Account" : "Customer Account"}
Current Points: ${formatPointUnitsForDisplay(customer.pointBalanceUnits)} points

Balances and transaction history were not changed.`;

export const identityChangeConfirmationMessage = (
  customer: Customer,
  type: CustomerIdentifierType,
  nextValue: string
): string => {
  const current = customerIdentifierValue(customer, type);
  return `${BRAND}

<b>Confirm Identifier ${current === null ? "Addition" : "Change"}</b>

Customer ID: ${customer.id}

${customerInfoBlock(customer)}

Identifier: ${identifierTypeLabel(type)}
Current Value: ${current === null ? "None" : escapeHtml(identifierDisplayValue(type, current))}
New Value: ${escapeHtml(identifierDisplayValue(type, nextValue))}`;
};

export const identityRemoveConfirmationMessage = (
  customer: Customer,
  type: CustomerIdentifierType
): string => {
  const current = customerIdentifierValue(customer, type);
  if (current === null) throw new Error("Customer identifier is missing.");
  return `${BRAND}

⚠️ <b>Remove Customer Identifier?</b>

Customer ID: ${customer.id}

${customerInfoBlock(customer)}

Remove: ${identifierTypeLabel(type)} — ${escapeHtml(identifierDisplayValue(type, current))}

Balances, transactions, and leaderboard totals will not be changed.`;
};

export const identityChangeSuccessMessage = (
  customer: Customer,
  type: CustomerIdentifierType,
  removed: boolean,
  duplicate: boolean
): string => `${BRAND}

${duplicate ? "ℹ️ This identifier change was already applied." : `✅ ${identifierTypeLabel(type)} ${removed ? "removed" : "saved"} successfully.`}

Customer ID: ${customer.id}

${customerInfoBlock(customer)}

Customer balances, transactions, and leaderboard totals were not changed.`;

export const addCustomerConfirmationMessage = (
  identifier: CustomerIdentifierInput
): string => `${BRAND}

<b>Confirm New Customer</b>

${customerInfoFromIdentifier(identifier)}
Starting Points: 0.00 points
Starting Reward Value: ≈ BDT 0`;

export const createCustomerForOperationConfirmationMessage = (
  identifier: CustomerIdentifierInput
): string => `${BRAND}

Customer Not Found

Create this customer with zero points and continue?

${customerInfoFromIdentifier(identifier)}`;
