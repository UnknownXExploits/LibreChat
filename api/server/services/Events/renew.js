const mongoose = require('mongoose');
const {
  createWatches,
  createConnections,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  isLeader,
  createRenewer,
  createProviders,
  createTokenStore,
  createProxyAwareFetch,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config/app');

const connections = createConnections(mongoose);

// Thin wiring over the TypeScript implementation in packages/api: the job that keeps the
// tokens of installs that act as an app current, and token connections' webhooks in line with
// their subscriptions. The server starts it and stops it on shutdown.
module.exports = createRenewer({
  getAppConfig,
  env: process.env,
  providers: createProviders({
    fetch: createProxyAwareFetch(),
    credentials: connections,
    tokens: createTokenStore({
      connections,
      subscriptions: createSubscriptions(mongoose),
      watches: createWatches(mongoose),
      env: process.env,
    }),
  }),
  leads: isLeader,
});
