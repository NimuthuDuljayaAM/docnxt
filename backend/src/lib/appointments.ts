import { prisma } from './prisma.js';

export const HOLD_MINUTES = 10;
export const CANCEL_CUTOFF_HOURS = 2;
export const BOOKING_WINDOW_DAYS = 30;
export const MAX_OPEN_HOLDS = 3;

// Appointments that currently take up a place in a session:
// confirmed ones, plus holds that have not expired yet
export function activeAppointmentFilter(now: Date = new Date()) {
  return {
    OR: [
      {
        status: {
          in: ['BOOKED', 'COMPLETED', 'NO_SHOW'] as ('BOOKED' | 'COMPLETED' | 'NO_SHOW')[],
        },
      },
      { status: 'PENDING' as const, holdExpiresAt: { gt: now } },
    ],
  };
}

// Session start + (queue number - 1) x minutes per patient
export function estimatedArrival(
  startsAt: Date,
  queueNumber: number,
  minutesPerPatient: number,
): Date {
  return new Date(startsAt.getTime() + (queueNumber - 1) * minutesPerPatient * 60_000);
}

// Marks holds that ran out of time as EXPIRED, which frees their numbers
export async function expireOldHolds(): Promise<number> {
  const result = await prisma.appointment.updateMany({
    where: { status: 'PENDING', holdExpiresAt: { lte: new Date() } },
    data: { status: 'EXPIRED' },
  });
  return result.count;
}

// The doctor's queue opens this many minutes before a session starts
export const DOCTOR_EARLY_MINUTES = 30;

// The number being served: the lowest confirmed booking that is not finished yet
export async function getNowServing(sessionId: number): Promise<number | null> {
  const next = await prisma.appointment.findFirst({
    where: { sessionId, status: 'BOOKED' },
    orderBy: { queueNumber: 'asc' },
    select: { queueNumber: true },
  });
  return next?.queueNumber ?? null;
}