const { config } = require('dotenv');
const local = config({ processEnv: {}, quiet: true }).parsed ?? {};

module.exports = {
  '/api/orders-socket/**': {
    target: process.env.API_ORIGIN ?? local.API_ORIGIN ?? 'http://127.0.0.1:3000',
    ws: true,
    changeOrigin: false,
  },
};
