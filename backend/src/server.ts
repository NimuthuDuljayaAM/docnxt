import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { prisma } from './lib/prisma.js';
import authRouter from './routes/auth.routes.js';

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());
app.use('/api/auth', authRouter);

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

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Docnxt API running on port ${PORT}`);
});