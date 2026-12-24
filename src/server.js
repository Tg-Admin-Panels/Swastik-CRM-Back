// Must stay the first import: other modules read process.env (JWT_SECRET, CORS_ORIGINS...) while they load.
import 'dotenv/config';
import mongoose from 'mongoose';
import connectDB from './config/db.js';
import app from './app.js';
import logger from './config/logger.js';
import User from './models/User.js';
import { startLeadInbox } from './services/metaLeadInbox.js';

// "Today / overdue / upcoming" use the server clock: keep it on Indian time even on UTC hosts.
process.env.TZ = process.env.TZ || 'Asia/Kolkata';

const PORT = process.env.PORT || 5000;

// Setup graceful error handlers for unexpected crash cases
process.on('uncaughtException', (err) => {
  logger.error(`UNCAUGHT EXCEPTION! Shutting down... Reason: ${err.message}\nStack: ${err.stack}`);
  process.exit(1);
});

// Database seeding helper
// Creates the first administrator only when the database has no users at all.
// Password comes from ADMIN_PASSWORD; in production nothing is created without it.
const seedAdminUser = async () => {
  try {
    if (await User.exists({})) return;

    const isDev = process.env.NODE_ENV === 'development';
    const password = process.env.ADMIN_PASSWORD || (isDev ? 'admin123' : '');
    if (!password || (!isDev && password.length < 8)) {
      logger.warn('[DATABASE SEED] No users exist and ADMIN_PASSWORD is not set (min 8 characters). '
        + 'Set ADMIN_PASSWORD and restart, or run: npm run db:seed');
      return;
    }

    const username = (process.env.ADMIN_USERNAME || 'admin').toLowerCase();
    await User.create({
      username,
      name: 'Administrator',
      password, // hashed by the pre-save hook
      email: process.env.ADMIN_EMAIL || 'admin@bhaktikunj.com',
      role: 'admin',
    });
    logger.info(`👤 [DATABASE SEED] Created first administrator "${username}"${isDev && !process.env.ADMIN_PASSWORD ? ' with the development password admin123' : ''}`);
  } catch (error) {
    logger.error(`Database seeding failed: ${error.message}`);
  }
};

// Start the database and backend server listener
const startServer = async () => {
  // Connect to MongoDB asynchronously in the background
  connectDB();

  // Run the admin seeding routine once Mongoose establishes a secure connection
  mongoose.connection.once('open', () => {
    seedAdminUser();
    startLeadInbox(); // retries Meta leads that could not be saved
  });

  // Listen to HTTP requests
  const server = app.listen(PORT, () => {
    logger.info(`🚀 Swastik Health Tech CRM Server successfully running on Port ${PORT}`);
    logger.info(`Environment: [${process.env.NODE_ENV || 'development'}]`);
  });

  process.on('unhandledRejection', (err) => {
    logger.error(`UNHANDLED REJECTION! Shutting down... Reason: ${err.message}\nStack: ${err.stack}`);
    server.close(() => {
      process.exit(1);
    });
  });
};

startServer();
