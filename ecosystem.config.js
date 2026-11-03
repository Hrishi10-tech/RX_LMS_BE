// PM2 process file. The app reads its config straight from process.env and
// does not load .env itself (no dotenv / ConfigModule), so Node loads it here
// via --env-file (Node >= 20.6). Secrets stay in .env, never in this file.
//
// PM2 caches env per process: after changing .env, run
//   pm2 delete lab-management-backend && pm2 start ecosystem.config.js
// rather than `pm2 restart`.
module.exports = {
  apps: [
    {
      name: 'lab-management-backend',
      cwd: __dirname,
      script: 'dist/main.js',
      node_args: '--env-file=.env',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      time: true,
    },
  ],
};
