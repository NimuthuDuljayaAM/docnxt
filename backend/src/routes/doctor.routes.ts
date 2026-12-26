import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import {
  activeAppointmentFilter,
  estimatedArrival,
  getNowServing,
  DOCTOR_EARLY_MINUTES,
} from '../lib/appointments.js';

const router = Router();

const idSchema = z.coerce.number().int().positive();

const createSessionSchema = z.object({
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  maxPatients: z.number().int().min(1).max(200),
  minutesPerPatient: z.number().int().min(1).max(120),
});

// Finds the doctor profile that belongs to the logged-in user
router.use(async (req, res, next) => {
  const doctor = await prisma.doctor.findUnique({
    where: { userId: req.user!.id },
    select: { id: true },
  });
  if (!doctor) {
    res.status(403).json({ error: 'Doctor profile not found' });
    return;
  }
  res.locals.doctorId = doctor.id;
  next();
});

router.post('/sessions', async (req, res) => {
  const doctorId = res.locals.doctorId as number;

  const parsed = createSessionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid input',
      details: z.flattenError(parsed.error).fieldErrors,
    });
    return;
  }

  const { maxPatients, minutesPerPatient } = parsed.data;
  const startsAt = new Date(parsed.data.startsAt);
  const endsAt = new Date(parsed.data.endsAt);
  const durationMinutes = (endsAt.getTime() - startsAt.getTime()) / 60000;

  if (startsAt <= new Date()) {
    res.status(400).json({ error: 'A session must start in the future' });
    return;
  }
  if (durationMinutes <= 0 || durationMinutes > 12 * 60) {
    res.status(400).json({ error: 'A session must end after it starts and last at most 12 hours' });
    return;
  }
  if (maxPatients * minutesPerPatient > durationMinutes) {
    res.status(400).json({
      error: 'Not enough time: maxPatients x minutesPerPatient must fit inside the session',
    });
    return;
  }

  const clash = await prisma.session.findFirst({
    where: {
      doctorId,
      OR: [
        { status: 'OPEN', startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
        { startsAt },
      ],
    },
    select: { id: true },
  });
  if (clash) {
    res.status(409).json({ error: 'You already have a session at this time' });
    return;
  }

  const session = await prisma.session.create({
    data: { doctorId, startsAt, endsAt, maxPatients, minutesPerPatient },
  });

  res.status(201).json({ session });
});

router.get('/sessions', async (req, res) => {
  const doctorId = res.locals.doctorId as number;
  const now = new Date();

  const sessions = await prisma.session.findMany({
    where: { doctorId },
    orderBy: { startsAt: 'desc' },
    take: 50,
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      maxPatients: true,
      minutesPerPatient: true,
      status: true,
      _count: { select: { appointments: { where: activeAppointmentFilter(now) } } },
    },
  });

  res.json({
    sessions: sessions.map((s) => ({
      id: s.id,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      maxPatients: s.maxPatients,
      minutesPerPatient: s.minutesPerPatient,
      status: s.status,
      activeAppointments: s._count.appointments,
      placesAvailable: Math.max(0, s.maxPatients - s._count.appointments),
    })),
  });
});

router.patch('/sessions/:id/cancel', async (req, res) => {
  const doctorId = res.locals.doctorId as number;

  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid session id' });
    return;
  }

  const session = await prisma.session.findFirst({ where: { id: id.data, doctorId } });
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  if (session.status !== 'OPEN') {
    res.status(409).json({ error: 'Only open sessions can be cancelled' });
    return;
  }

  // Cancel the session, its bookings, and notify the patients, all or nothing
  const cancelledAppointments = await prisma.$transaction(async (tx) => {
    const affected = await tx.appointment.findMany({
      where: { sessionId: session.id, status: { in: ['PENDING', 'BOOKED'] } },
      select: { id: true, bookedBy: { select: { userId: true } } },
    });

    await tx.session.update({ where: { id: session.id }, data: { status: 'CANCELLED' } });
    await tx.appointment.updateMany({
      where: { id: { in: affected.map((a) => a.id) } },
      data: { status: 'CANCELLED' },
    });
    await tx.notification.createMany({
      data: affected.map((a) => ({
        userId: a.bookedBy.userId,
        appointmentId: a.id,
        type: 'SESSION_CANCELLED' as const,
      })),
    });

    return affected.length;
  });

  res.json({ status: 'cancelled', cancelledAppointments });
});

// ---------- Live queue for one session ----------
router.get('/sessions/:id/queue', async (req, res) => {
  const doctorId = res.locals.doctorId as number;

  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid session id' });
    return;
  }

  const session = await prisma.session.findFirst({
    where: { id: id.data, doctorId },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      maxPatients: true,
      minutesPerPatient: true,
      status: true,
    },
  });
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const now = new Date();

  const [appointments, activeAppointments] = await Promise.all([
    prisma.appointment.findMany({
      where: { sessionId: session.id, status: { in: ['BOOKED', 'COMPLETED', 'NO_SHOW'] } },
      orderBy: { queueNumber: 'asc' },
      select: {
        id: true,
        queueNumber: true,
        patientName: true,
        phone: true,
        reason: true,
        status: true,
      },
    }),
    prisma.appointment.count({
      where: { sessionId: session.id, ...activeAppointmentFilter(now) },
    }),
  ]);

  const live =
    session.status === 'OPEN' &&
    session.startsAt.getTime() <= now.getTime() + DOCTOR_EARLY_MINUTES * 60_000;
  const nowServing = live ? (appointments.find((a) => a.status === 'BOOKED')?.queueNumber ?? null) : null;

  res.json({
    session: {
      ...session,
      activeAppointments,
      placesAvailable: Math.max(0, session.maxPatients - activeAppointments),
    },
    live,
    nowServing,
    queue: appointments.map((a) => ({
      ...a,
      estimatedArrivalAt: estimatedArrival(session.startsAt, a.queueNumber, session.minutesPerPatient),
    })),
  });
});

// ---------- Mark a patient as done or no-show ----------
const statusSchema = z.object({ status: z.enum(['COMPLETED', 'NO_SHOW']) });

router.patch('/appointments/:id/status', async (req, res) => {
  const doctorId = res.locals.doctorId as number;

  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid appointment id' });
    return;
  }

  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Status must be COMPLETED or NO_SHOW' });
    return;
  }

  // Ownership check: the appointment must belong to one of this doctor's sessions
  const appointment = await prisma.appointment.findFirst({
    where: { id: id.data, session: { doctorId } },
    select: { sessionId: true, status: true, session: { select: { status: true, startsAt: true } } },
  });
  if (!appointment) {
    res.status(404).json({ error: 'Appointment not found' });
    return;
  }
  if (appointment.status !== 'BOOKED') {
    res.status(409).json({ error: 'Only confirmed bookings can be updated' });
    return;
  }
  if (appointment.session.status !== 'OPEN') {
    res.status(409).json({ error: 'This session is not open' });
    return;
  }

  const opensAt = new Date(appointment.session.startsAt.getTime() - DOCTOR_EARLY_MINUTES * 60_000);
  if (new Date() < opensAt) {
    res.status(409).json({
      error: `The queue opens ${DOCTOR_EARLY_MINUTES} minutes before the session starts`,
    });
    return;
  }

  const result = await prisma.appointment.updateMany({
    where: { id: id.data, status: 'BOOKED' },
    data: { status: parsed.data.status },
  });
  if (result.count === 0) {
    res.status(409).json({ error: 'Only confirmed bookings can be updated' });
    return;
  }

  const nowServing = await getNowServing(appointment.sessionId);
  res.json({ status: parsed.data.status, nowServing });
});

export default router;