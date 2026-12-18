import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { activeAppointmentFilter } from '../lib/appointments.js';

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

export default router;