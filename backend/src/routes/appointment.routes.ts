import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import {
  estimatedArrival,
  HOLD_MINUTES,
  CANCEL_CUTOFF_HOURS,
  BOOKING_WINDOW_DAYS,
  MAX_OPEN_HOLDS,
} from '../lib/appointments.js';

const router = Router();

const idSchema = z.coerce.number().int().positive();

class BookingError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const appointmentSelect = {
  id: true,
  queueNumber: true,
  status: true,
  patientName: true,
  phone: true,
  reason: true,
  session: {
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      minutesPerPatient: true,
      doctor: {
        select: {
          id: true,
          user: { select: { name: true } },
          specialty: { select: { name: true } },
        },
      },
    },
  },
} as const;

type AppointmentRow = {
  id: number;
  queueNumber: number;
  status: string;
  patientName: string;
  phone: string;
  reason: string | null;
  session: {
    id: number;
    startsAt: Date;
    endsAt: Date;
    minutesPerPatient: number;
    doctor: { id: number; user: { name: string }; specialty: { name: string } };
  };
};

function toDto(a: AppointmentRow) {
  return {
    id: a.id,
    queueNumber: a.queueNumber,
    status: a.status,
    patientName: a.patientName,
    phone: a.phone,
    reason: a.reason,
    sessionId: a.session.id,
    sessionStartsAt: a.session.startsAt,
    sessionEndsAt: a.session.endsAt,
    estimatedArrivalAt: estimatedArrival(
      a.session.startsAt,
      a.queueNumber,
      a.session.minutesPerPatient,
    ),
    doctor: {
      id: a.session.doctor.id,
      name: a.session.doctor.user.name,
      specialty: a.session.doctor.specialty.name,
    },
  };
}

// Finds the patient profile that belongs to the logged-in user
router.use(async (req, res, next) => {
  const patient = await prisma.patient.findUnique({
    where: { userId: req.user!.id },
    select: { id: true },
  });
  if (!patient) {
    res.status(403).json({ error: 'Patient profile not found' });
    return;
  }
  res.locals.patientId = patient.id;
  next();
});

// ---------- 1. Start a booking: hold the next queue number ----------
const holdSchema = z.object({ sessionId: z.number().int().positive() });

router.post('/hold', async (req, res) => {
  const patientId = res.locals.patientId as number;

  const parsed = holdSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid input' });
    return;
  }
  const { sessionId } = parsed.data;

  try {
    const result = await prisma.$transaction(async (tx) => {
      // Lock this session row: other bookings for the same session wait here
      await tx.$queryRaw`SELECT "id" FROM "sessions" WHERE "id" = ${sessionId} FOR UPDATE`;

      const now = new Date();

      const session = await tx.session.findUnique({
        where: { id: sessionId },
        select: {
          startsAt: true,
          maxPatients: true,
          minutesPerPatient: true,
          status: true,
          doctor: { select: { isActive: true, user: { select: { name: true } } } },
        },
      });

      if (!session || session.status !== 'OPEN' || !session.doctor.isActive) {
        throw new BookingError(404, 'Session not available');
      }
      if (session.startsAt <= now) {
        throw new BookingError(409, 'This session has already started');
      }
      const latest = new Date(now.getTime() + BOOKING_WINDOW_DAYS * 86_400_000);
      if (session.startsAt > latest) {
        throw new BookingError(409, `Sessions can be booked up to ${BOOKING_WINDOW_DAYS} days ahead`);
      }

      const openHolds = await tx.appointment.count({
        where: { bookedByPatientId: patientId, status: 'PENDING', holdExpiresAt: { gt: now } },
      });
      if (openHolds >= MAX_OPEN_HOLDS) {
        throw new BookingError(429, 'Please finish or cancel your current bookings first');
      }

      // Release holds in this session that ran out of time, so their numbers are free again
      await tx.appointment.updateMany({
        where: { sessionId, status: 'PENDING', holdExpiresAt: { lte: now } },
        data: { status: 'EXPIRED' },
      });

      const taken = await tx.appointment.findMany({
        where: { sessionId, status: { in: ['PENDING', 'BOOKED', 'COMPLETED', 'NO_SHOW'] } },
        select: { queueNumber: true },
      });
      if (taken.length >= session.maxPatients) {
        throw new BookingError(409, 'This session is fully booked');
      }

      // The smallest free number: a cancelled number goes to the next patient who books
      const used = new Set(taken.map((t) => t.queueNumber));
      let queueNumber = 1;
      while (used.has(queueNumber)) queueNumber++;

      const user = await tx.user.findUniqueOrThrow({
        where: { id: req.user!.id },
        select: { name: true, phone: true },
      });

      const appointment = await tx.appointment.create({
        data: {
          sessionId,
          bookedByPatientId: patientId,
          queueNumber,
          patientName: user.name,
          phone: user.phone ?? '',
          status: 'PENDING',
          holdExpiresAt: new Date(now.getTime() + HOLD_MINUTES * 60_000),
        },
        select: { id: true, queueNumber: true, holdExpiresAt: true },
      });

      return { appointment, session };
    });

    res.status(201).json({
      appointment: {
        id: result.appointment.id,
        sessionId,
        queueNumber: result.appointment.queueNumber,
        holdExpiresAt: result.appointment.holdExpiresAt,
        estimatedArrivalAt: estimatedArrival(
          result.session.startsAt,
          result.appointment.queueNumber,
          result.session.minutesPerPatient,
        ),
        doctorName: result.session.doctor.user.name,
      },
    });
  } catch (error) {
    if (error instanceof BookingError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    throw error;
  }
});

// ---------- 2. Confirm: the patient details form ----------
const confirmSchema = z.object({
  patientName: z.string().trim().min(2).max(100),
  phone: z.string().trim().min(7).max(20),
  email: z.string().trim().toLowerCase().pipe(z.email()).optional(),
  address: z.string().trim().max(200).optional(),
  ongoingUpdates: z.boolean().default(false),
  noShowRefund: z.boolean().default(false),
  reason: z.string().trim().max(500).optional(),
  acceptTerms: z.literal(true, { error: 'You must accept the Terms and Conditions' }),
});

router.post('/:id/confirm', async (req, res) => {
  const patientId = res.locals.patientId as number;

  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid appointment id' });
    return;
  }

  const parsed = confirmSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid input',
      details: z.flattenError(parsed.error).fieldErrors,
    });
    return;
  }

  // Ownership check: you can only confirm your own bookings
  const appointment = await prisma.appointment.findFirst({
    where: { id: id.data, bookedByPatientId: patientId },
    select: { status: true },
  });
  if (!appointment) {
    res.status(404).json({ error: 'Booking not found' });
    return;
  }
  if (appointment.status !== 'PENDING') {
    res.status(409).json({ error: 'This booking is not waiting for confirmation' });
    return;
  }

  const me = await prisma.user.findUniqueOrThrow({
    where: { id: req.user!.id },
    select: { email: true },
  });
  const { patientName, phone, email, address, ongoingUpdates, noShowRefund, reason } = parsed.data;
  const now = new Date();

  // The server decides whether the hold is still valid, never the browser timer
  const confirmed = await prisma.$transaction(async (tx) => {
    const updated = await tx.appointment.updateMany({
      where: { id: id.data, status: 'PENDING', holdExpiresAt: { gt: now } },
      data: {
        status: 'BOOKED',
        holdExpiresAt: null,
        patientName,
        phone,
        email: email ?? me.email,
        address,
        ongoingUpdates,
        noShowRefund,
        reason,
      },
    });
    if (updated.count === 0) return false;

    await tx.notification.create({
      data: { userId: req.user!.id, appointmentId: id.data, type: 'BOOKING_CONFIRMED' },
    });
    return true;
  });

  if (!confirmed) {
    await prisma.appointment.updateMany({
      where: { id: id.data, status: 'PENDING', holdExpiresAt: { lte: now } },
      data: { status: 'EXPIRED' },
    });
    res.status(410).json({
      error: 'Your 10 minute hold has expired. Please choose a session again.',
    });
    return;
  }

  const full = await prisma.appointment.findUniqueOrThrow({
    where: { id: id.data },
    select: appointmentSelect,
  });
  res.json({ appointment: toDto(full) });
});

// ---------- 3. Cancel ----------
router.patch('/:id/cancel', async (req, res) => {
  const patientId = res.locals.patientId as number;

  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid appointment id' });
    return;
  }

  const appointment = await prisma.appointment.findFirst({
    where: { id: id.data, bookedByPatientId: patientId },
    select: { status: true, session: { select: { startsAt: true } } },
  });
  if (!appointment) {
    res.status(404).json({ error: 'Booking not found' });
    return;
  }
  if (appointment.status !== 'PENDING' && appointment.status !== 'BOOKED') {
    res.status(409).json({ error: 'This booking cannot be cancelled' });
    return;
  }

  if (appointment.status === 'BOOKED') {
    const cutoff = new Date(appointment.session.startsAt.getTime() - CANCEL_CUTOFF_HOURS * 3_600_000);
    if (new Date() > cutoff) {
      res.status(409).json({
        error: `Bookings can only be cancelled up to ${CANCEL_CUTOFF_HOURS} hours before the session starts`,
      });
      return;
    }
  }

  const result = await prisma.appointment.updateMany({
    where: { id: id.data, status: { in: ['PENDING', 'BOOKED'] } },
    data: { status: 'CANCELLED', holdExpiresAt: null },
  });
  if (result.count === 0) {
    res.status(409).json({ error: 'This booking cannot be cancelled' });
    return;
  }

  if (appointment.status === 'BOOKED') {
    await prisma.notification.create({
      data: { userId: req.user!.id, appointmentId: id.data, type: 'BOOKING_CANCELLED' },
    });
  }

  res.json({ status: 'cancelled' });
});

// ---------- 4. My appointments ----------
const mineSchema = z.object({ tab: z.enum(['upcoming', 'past']).default('upcoming') });

router.get('/mine', async (req, res) => {
  const patientId = res.locals.patientId as number;

  const parsed = mineSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query' });
    return;
  }

  const now = new Date();
  const upcoming = parsed.data.tab === 'upcoming';

  const appointments = await prisma.appointment.findMany({
    where: upcoming
      ? { bookedByPatientId: patientId, status: 'BOOKED', session: { endsAt: { gt: now } } }
      : {
          bookedByPatientId: patientId,
          OR: [
            { status: { in: ['COMPLETED', 'NO_SHOW', 'CANCELLED'] } },
            { status: 'BOOKED', session: { endsAt: { lte: now } } },
          ],
        },
    orderBy: { session: { startsAt: upcoming ? 'asc' : 'desc' } },
    take: 50,
    select: appointmentSelect,
  });

  res.json({ appointments: appointments.map(toDto) });
});

export default router;