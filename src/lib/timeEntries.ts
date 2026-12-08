import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { commentInclude, toCommentDTO, type CommentDTO } from "./comments";
import {
  EOD_PUBLISH_TIME,
  etToday,
  etDateStringToStorageDate,
  storageDateToEtDateString,
  scheduledInstant,
  formatEtTime,
  formatEtDateLong,
  hasUrgent,
} from "./time";
import type {
  StartDayInput,
  EndDayInput,
  ResolveStaleInput,
  PtoInput,
  UpdateTaskInput,
} from "./validation";

export type MutationResult =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Serializable view of a daily report for client components.
 *
 * The app tracks what a VA worked on, not when: no clock times or hours. The
 * old `timeIn` / `timeOut` / `hoursWorked` columns are still on TimeEntry so
 * past rows keep their data, but nothing writes or shows them any more.
 */
export interface EntryDTO {
  id: string;
  workDate: string;
  workDateLabel: string;
  status: "OPEN" | "CLOSED" | "INCOMPLETE";
  entryType: "WORK" | "PTO";
  startOfDayTasks: string;
  endOfDayTasks: string | null;
  urgentNeed: string | null;
  hasUrgent: boolean;
  /** When the End-of-Day report is scheduled to reach the admins (5 PM ET). */
  publishAtLabel: string | null;
  /** True while publishAt is still in the future — held from the admin view. */
  isScheduled: boolean;
}

/** An entry that has admin feedback, surfaced on the VA dashboard. */
export interface FeedbackEntryDTO {
  entryId: string;
  workDate: string;
  workDateLabel: string;
  entryType: "WORK" | "PTO";
  comments: CommentDTO[];
}

export interface VaDayState {
  today: string;
  todayLabel: string;
  /** Today's entry, whatever its status (OPEN active session, or CLOSED summary). */
  todayEntry: EntryDTO | null;
  /** Prior days flagged INCOMPLETE that still need an End-of-Day report. */
  stale: EntryDTO[];
  /** Entries that have admin feedback, most recent first. */
  feedback: FeedbackEntryDTO[];
  /** Every entry with admin feedback, read or not (latest 60) — the "Feedback history" view. */
  feedbackHistory: FeedbackEntryDTO[];
  /** How many received comments the VA hasn't seen yet (drives the notification). */
  unreadCommentCount: number;
  /** Today's tasks from the weekly planner — prefills Start of Day. */
  todayPlan: string | null;
}

function toDTO(entry: {
  id: string;
  workDate: Date;
  status: string;
  entryType: string;
  startOfDayTasks: string;
  endOfDayTasks: string | null;
  urgentNeed: string | null;
  publishAt: Date | null;
}): EntryDTO {
  const workDate = storageDateToEtDateString(entry.workDate);
  const isScheduled =
    entry.publishAt != null && entry.publishAt.getTime() > Date.now();
  return {
    id: entry.id,
    workDate,
    workDateLabel: formatEtDateLong(workDate),
    status: entry.status as EntryDTO["status"],
    entryType: entry.entryType as EntryDTO["entryType"],
    startOfDayTasks: entry.startOfDayTasks,
    endOfDayTasks: entry.endOfDayTasks,
    urgentNeed: entry.urgentNeed,
    hasUrgent: hasUrgent(entry.urgentNeed),
    publishAtLabel: entry.publishAt ? formatEtTime(entry.publishAt) : null,
    isScheduled,
  };
}

/**
 * Transient connectivity errors worth retrying — chiefly Neon serverless
 * resuming from autosuspend, which can drop the connection or exceed the
 * transaction's start window (Prisma P2028: "Unable to start a transaction in
 * the given time"). Business-logic throws (duplicate session, etc.) are NOT
 * transient and must propagate on the first try.
 */
function isTransientDbError(e: unknown): boolean {
  const code =
    e instanceof Prisma.PrismaClientKnownRequestError ? e.code : undefined;
  if (code && ["P2028", "P1001", "P1002", "P1008", "P1017"].includes(code)) {
    return true;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /transaction api error|unable to start a transaction|terminating connection due to administrator command|connection (?:closed|reset|terminated)|econnreset|server has closed the connection/i.test(
    msg,
  );
}

/**
 * Run an interactive transaction with a generous start window (so a Neon cold
 * start doesn't blow the default 2s `maxWait`) and a few automatic retries on
 * transient connectivity errors. The callback must be idempotent — it re-runs
 * on retry — which ours are (they re-check state before writing).
 */
export async function withTx<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const options = { maxWait: 8000, timeout: 15000 };
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(fn, options);
    } catch (e) {
      lastError = e;
      if (!isTransientDbError(e)) throw e;
      // Short backoff to let Neon finish resuming before the next attempt.
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  throw lastError;
}

/**
 * Safeguard: mark any of this VA's OPEN days from a *previous* ET day as
 * INCOMPLETE — a Start of Day with no End-of-Day report. Never invents a report.
 */
export async function flagStaleSessions(vaId: string): Promise<void> {
  const todayStorage = etDateStringToStorageDate(etToday());
  await prisma.timeEntry.updateMany({
    where: { vaId, status: "OPEN", workDate: { lt: todayStorage } },
    data: { status: "INCOMPLETE" },
  });
}

/** Everything the VA "my day" screen needs, after running the stale safeguard. */
export async function getVaDayState(vaId: string): Promise<VaDayState> {
  await flagStaleSessions(vaId);

  const today = etToday();
  const todayStorage = etDateStringToStorageDate(today);

  const [staleRows, todayEntry, commentedRows, todayPlan, historyRows] = await Promise.all([
    prisma.timeEntry.findMany({
      where: { vaId, status: "INCOMPLETE" },
      orderBy: { workDate: "desc" },
    }),
    prisma.timeEntry.findFirst({ where: { vaId, workDate: todayStorage } }),
    // Only entries that still carry UNREAD feedback. This is what makes the
    // dashboard's "Done" button stick: acknowledging sets `readAt` on every
    // comment, so on the next load nothing matches here and the panel stays
    // gone until an admin writes something new. The comments themselves are
    // never deleted — the whole thread is still returned for context, and
    // admins keep the full history on their own dashboard.
    prisma.timeEntry.findMany({
      where: { vaId, comments: { some: { readAt: null } } },
      include: commentInclude,
      orderBy: { workDate: "desc" },
      take: 20,
    }),
    prisma.dayPlan.findUnique({
      where: { vaId_workDate: { vaId, workDate: todayStorage } },
      select: { startOfDayTasks: true },
    }),
    // Read feedback too, so a VA who pressed "Done" can still find it.
    prisma.timeEntry.findMany({
      where: { vaId, comments: { some: {} } },
      include: commentInclude,
      orderBy: { workDate: "desc" },
      take: 60,
    }),
  ]);

  const toFeedback = (r: (typeof commentedRows)[number]): FeedbackEntryDTO => {
    const workDate = storageDateToEtDateString(r.workDate);
    return {
      entryId: r.id,
      workDate,
      workDateLabel: formatEtDateLong(workDate),
      entryType: r.entryType as FeedbackEntryDTO["entryType"],
      comments: r.comments.map(toCommentDTO),
    };
  };
  const feedback = commentedRows.map(toFeedback);

  const unreadCommentCount = feedback.reduce(
    (sum, f) => sum + f.comments.filter((c) => c.unread).length,
    0,
  );

  return {
    today,
    todayLabel: formatEtDateLong(today),
    todayEntry: todayEntry ? toDTO(todayEntry) : null,
    stale: staleRows.map(toDTO),
    feedback,
    feedbackHistory: historyRows.map(toFeedback),
    unreadCommentCount,
    todayPlan: todayPlan?.startOfDayTasks ?? null,
  };
}

/** Start of Day: creates today's OPEN entry, guarding against duplicates. */
export async function startDayForVa(
  vaId: string,
  input: StartDayInput,
): Promise<MutationResult> {
  const workDate = etDateStringToStorageDate(etToday());

  try {
    await withTx(async (tx) => {
      // Re-run the stale safeguard inside the transaction for consistency.
      await tx.timeEntry.updateMany({
        where: { vaId, status: "OPEN", workDate: { lt: workDate } },
        data: { status: "INCOMPLETE" },
      });

      const existingToday = await tx.timeEntry.findFirst({
        where: { vaId, workDate },
      });
      if (existingToday) {
        throw new Error(
          existingToday.status === "OPEN"
            ? "You’ve already sent today’s Start of Day. Send your End of Day when you’re done."
            : "You’ve already logged today.",
        );
      }

      const openElsewhere = await tx.timeEntry.findFirst({
        where: { vaId, status: "OPEN" },
      });
      if (openElsewhere) {
        throw new Error(
          "You have an unfinished day. Send its End-of-Day report before starting a new one.",
        );
      }

      await tx.timeEntry.create({
        data: {
          vaId,
          workDate,
          startOfDayTasks: input.startOfDayTasks,
          urgentNeed: input.urgentNeed ?? null,
          status: "OPEN",
        },
      });
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: messageFrom(e) };
  }
}

/**
 * End of Day: closes today's OPEN entry. When `scheduled` (every role but
 * VA_NEW) the report is held from admins until 5:00 PM ET on the work date, and
 * visible at once if it is already past that; otherwise it is visible at once.
 * The start-of-day part stays visible to admins throughout.
 */
export async function endDayForVa(
  vaId: string,
  input: EndDayInput,
  scheduled = true,
): Promise<MutationResult> {
  try {
    await withTx(async (tx) => {
      const active = await tx.timeEntry.findFirst({
        where: { vaId, status: "OPEN" },
      });
      if (!active) throw new Error("There’s no open day to finish.");
      await tx.timeEntry.update({
        where: { id: active.id },
        data: {
          endOfDayTasks: input.endOfDayTasks,
          status: "CLOSED",
          publishAt: scheduled
            ? scheduledInstant(storageDateToEtDateString(active.workDate), EOD_PUBLISH_TIME)
            : null,
        },
      });
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: messageFrom(e) };
  }
}

/** Finish a past day that never got its End-of-Day report (INCOMPLETE). */
export async function resolveStaleForVa(
  vaId: string,
  input: ResolveStaleInput,
): Promise<MutationResult> {
  try {
    await withTx(async (tx) => {
      const entry = await tx.timeEntry.findFirst({
        where: {
          id: input.entryId,
          vaId,
          status: { in: ["INCOMPLETE", "OPEN"] },
        },
      });
      if (!entry) throw new Error("That day could not be found.");
      // No publishAt: the work date is already over, so it shows at once.
      await tx.timeEntry.update({
        where: { id: entry.id },
        data: { endOfDayTasks: input.endOfDayTasks, status: "CLOSED" },
      });
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: messageFrom(e) };
  }
}

/** Log a PTO / vacation day — a day marker, no report needed. */
export async function logPtoForVa(
  vaId: string,
  input: PtoInput,
): Promise<MutationResult> {
  const workDate = etDateStringToStorageDate(input.date);

  try {
    await withTx(async (tx) => {
      const existing = await tx.timeEntry.findFirst({
        where: { vaId, workDate },
      });
      if (existing) {
        throw new Error(
          "You already have an entry for that day. Remove it before logging PTO.",
        );
      }
      await tx.timeEntry.create({
        data: {
          vaId,
          workDate,
          entryType: "PTO",
          status: "CLOSED",
          startOfDayTasks: input.note ?? "Paid time off / Vacation",
        },
      });
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: messageFrom(e) };
  }
}

/**
 * VA edits their own start-of-day tasks or end-of-day report in place. The
 * `vaId` in the where-clause enforces ownership — a VA can only edit their own
 * entries. Reaches admins on the next dashboard load (revalidated by the action).
 */
export async function updateEntryTextForVa(
  vaId: string,
  input: UpdateTaskInput,
): Promise<MutationResult> {
  try {
    const res = await prisma.timeEntry.updateMany({
      where: { id: input.entryId, vaId },
      data:
        input.field === "START"
          ? { startOfDayTasks: input.value }
          : { endOfDayTasks: input.value },
    });
    if (res.count === 0) {
      return { ok: false, message: "That entry could not be found." };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, message: messageFrom(e) };
  }
}

/**
 * The Start-of-Day text behind a VA's End-of-Day draft. Only an unfinished day
 * (OPEN today, or INCOMPLETE from before) qualifies, and `vaId` in the where
 * clause means a VA can only ever draft from their own entry.
 */
export async function getStartOfDayForDraft(
  vaId: string,
  entryId: string,
): Promise<string | null> {
  const entry = await prisma.timeEntry.findFirst({
    where: { id: entryId, vaId, status: { in: ["OPEN", "INCOMPLETE"] } },
    select: { startOfDayTasks: true },
  });
  return entry?.startOfDayTasks ?? null;
}

export function messageFrom(e: unknown): string {
  // Never surface raw DB/connectivity errors (e.g. Neon resuming) to the user.
  if (isTransientDbError(e)) {
    return "The server was waking up and didn’t respond in time. Please try again in a moment.";
  }
  return e instanceof Error && e.message
    ? e.message
    : "Something went wrong. Please try again.";
}
