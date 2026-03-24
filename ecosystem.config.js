module.exports = {
  apps: [{
    name: 'vila-translate',
    script: 'bot/index.js',
    cwd: '/root/.openclaw/workspace/vila-translate',
    out_file: '/root/.openclaw/workspace/vila-translate/bot.log',
    error_file: '/root/.openclaw/workspace/vila-translate/error.log',
    time: true,
    autorestart: true,
    watch: false,
    env: {
      NODE_ENV: 'production'
    }
  }]
};
