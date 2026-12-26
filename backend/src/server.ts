import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { prisma } from './lib/prisma.js';
import authRouter from './routes/auth.routes.js';
import catalogRouter from './routes/catalog.routes.js';
import adminRouter from './routes/admin.routes.js';
import { requireAuth, requireRole } from './middleware/auth.js';
import appointmentRouter from './routes/appointment.routes.js';
import doctorRouter from './routes/doctor.routes.js';
import { expireOldHolds } from './lib/appointments.js';

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'docnxt-api' });
});

app.get('/api/health/db', async (req, res) => {
  try {
    const users = await prisma.user.count();
    res.json({ status: 'ok', database: 'connected', users });
  } catch (error) {
    console.error(error);
    res.status(500).json({ status: 'error', database: 'unreachable' });
  }
});

app.use('/api/auth', authRouter);
app.use('/api', catalogRouter);
app.use('/api/admin', requireAuth, requireRole('ADMIN'), adminRouter);
app.use('/api/doctor', requireAuth, requireRole('DOCTOR'), doctorRouter);
app.use('/api/appointments', requireAuth, requireRole('PATIENT'), appointmentRouter);

// Catches any unexpected error so the server never leaks details
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

setInterval(() => {
  expireOldHolds().catch((error) => console.error('Could not expire holds', error));
}, 60_000);

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Docnxt API running on port ${PORT}`);
});