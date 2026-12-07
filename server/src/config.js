import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

export const config = {
  port: Number(process.env.PORT || 4000),
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  firebaseDatabaseUrl:
    process.env.FIREBASE_DATABASE_URL ||
    'https://sumitkathrotiya-4ed65-default-rtdb.asia-southeast1.firebasedatabase.app',
  firebaseServiceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
  firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
  googleServiceAccountPath: process.env.GOOGLE_SERVICE_ACCOUNT_PATH || '',
  googleServiceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
  googleDriveRootFolderId: process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || '',
  googleApiKey:
    process.env.GOOGLE_API_KEY || 'AIzaSyBeGEj7wu6CeIeX8zvqNo-cylp3Njyn3Ms',
  previewMaxEdge: Number(process.env.PREVIEW_MAX_EDGE || 1920),
  previewTargetKb: Number(process.env.PREVIEW_TARGET_KB || 350),
  watermarkText: process.env.WATERMARK_TEXT || 'Apt Aura Photography',
  retentionDays: Number(process.env.RETENTION_DAYS || 180),
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'studio@aptaura.com',
  },
  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID || '',
    authToken: process.env.TWILIO_AUTH_TOKEN || '',
    whatsappFrom: process.env.TWILIO_WHATSAPP_FROM || '',
  },
  rootDir: path.resolve(__dirname, '..'),
};
