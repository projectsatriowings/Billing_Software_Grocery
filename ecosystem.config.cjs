module.exports = {
  apps: [
    {
      name: 'billing-textile',
      script: 'server/src/index.ts',
      interpreter: 'node',
      interpreter_args: '--import tsx',
      exec_mode: 'fork',
      instances: 1,
      wait_ready: true,
      listen_timeout: 60000,
      kill_timeout: 5000,
      restart_delay: 2000,
      max_restarts: 10,
      min_uptime: '5s',
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
