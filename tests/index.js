/* eslint-env node */

import * as api from './api.tests.js'
import * as customApi from './customApi.tests.js'
import * as cors from './cors.tests.js'
import * as auth from './auth.tests.js'
import * as ws from './ws.tests.js'
import * as storage from './storage.tests.js'
import * as computeWorker from './computeWorker.tests.js'
import * as agents from './agents.tests.js'
import * as deleteDoc from './delete.tests.js'
import * as versions from './versions.tests.js'
import * as stream from './stream.tests.js'
import * as subscriptions from './subscriptions.tests.js'
import * as worker from './worker.tests.js'
import * as presence from './presence.tests.js'
import * as permissions from './permissions.tests.js'
import * as permissionsEnforcement from './permissionsEnforcement.tests.js'
import * as logger from './logger.tests.js'
import * as envConf from './env-conf.tests.js'
import * as config from './config.tests.js'
import * as shutdown from './shutdown.tests.js'
import * as updated from './updated.tests.js'
import * as migrate from './migrate.tests.js'
import * as cluster from './cluster.tests.js'
import * as sentinel from './sentinel.tests.js'
import { runTests } from 'lib0/testing'

runTests({
  logger,
  envConf,
  config,
  permissions,
  permissionsEnforcement,
  computeWorker,
  storage,
  stream,
  subscriptions,
  worker,
  presence,
  api,
  customApi,
  cors,
  auth,
  ws,
  agents,
  deleteDoc,
  versions,
  updated,
  migrate,
  cluster,
  sentinel,
  shutdown
}).then(success => {
  process.exit(success ? 0 : 1)
})
