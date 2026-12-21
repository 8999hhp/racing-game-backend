// 可选：若云主机习惯使用 PM2 而不是 systemd，可使用此配置。
// pm2 start ecosystem.config.cjs --env production && pm2 save
module.exports = {
  apps: [
    {
      name: 'vesper-api',
      script: 'dist/server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      env_production: { NODE_ENV: 'production' },
      max_memory_restart: '300M',
      error_file: './logs/error.log',
      out_file: './logs/out.log',
      merge_logs: true,
      autorestart: true,
      watch: false,
    },
  ],
};
