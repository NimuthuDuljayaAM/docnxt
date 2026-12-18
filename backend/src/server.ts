import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'docnxt-api' });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Docnxt API running on port ${PORT}`);
});