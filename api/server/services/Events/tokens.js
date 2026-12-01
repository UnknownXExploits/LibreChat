const mongoose = require('mongoose');
const {
  createWatches,
  createConnections,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  createProviders,
  createTokenStore,
  createTokenUpkeep,
  createTokenHandlers,
  createProxyAwareFetch,
} = require('@librechat/api');

const getAppConfig = () => require('~/server/services/Config/app').getAppConfig();
const connections = createConnections(mongoose);
const providers = createProviders({
  fetch: createProxyAwareFetch(),
  tokens: createTokenStore({
    connections,
    subscriptions: createSubscriptions(mongoose),
    watches: createWatches(mongoose),
    env: process.env,
  }),
});

// Thin wiring over the TypeScript implementation in packages/api: GitHub token connections,
// each someone's own token whose repository and organization webhooks the deployment makes.
const handlers = createTokenHandlers({
  connections,
  getAppConfig,
  env: process.env,
  providers,
  // Lazy: the sharing service loads the permission service, which the handlers need only per request.
  sharing: {
    welcome: (connection) => require('./sharing').welcome(connection),
    forget: (connection) => require('./sharing').forget(connection),
    describe: (listed, user) => require('./sharing').describe(listed, user),
  },
});

const upkeep = createTokenUpkeep({ getAppConfig, env: process.env, providers });

module.exports = {
  create: handlers.create,
  remove: handlers.remove,
  clear: handlers.clear,
  upkeep,
};
