#!/usr/bin/env node

const { Database } = require('arangojs');
const fs = require('fs').promises;
const readline = require('readline');

// The rule is fetched, not assumed: a module that no longer exports the
// predicate (a rename, a partial copy) would otherwise fail much later,
// inside the first collection creation, with a message that points
// nowhere near the cause.
function assertSharedRule(rule) {
  if (typeof rule !== 'function') {
    throw new TypeError('the shared duplicate-name rule does not export isArangoDuplicateName');
  }
  return rule;
}

// "The file itself is absent", as opposed to "the module loaded and its own
// dependency is missing". Node's MODULE_NOT_FOUND message answers both: the
// FIRST LINE names the module that could not be resolved, the rest is the
// require STACK. The needle is the EXACT quoted specifier, and node's stack
// lines quote ABSOLUTE paths — so the specifier appears on the first line
// only. The first-line read is therefore belt-and-braces: it keeps the rule
// true if the needle is ever loosened to a bare substring, which a stack
// line WOULD match.
function isMissingModule(err, specifier) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') return false;
  return String(err.message || '')
    .split('\n')[0]
    .includes(`'${specifier}'`);
}

// The duplicate-name rule has ONE home: components/shared/lib
// (arango-duplicate-name.js), beside the absence class. This script is a
// STANDALONE CLI — it sits in a checkout
// (components/gov-chat-backend/scripts/new-schema-scripts) and in the
// backend image, so the shared tree sits at two different depths; the image
// spelling comes first, the checkout spelling is the fallback (the
// okf-server script precedent). A DEEP import, not the barrel: the barrel
// opens the shared logger's file transports and the shared DB driver, and a
// one-shot schema creator must not drag either in.
function loadIsArangoDuplicateName() {
  try {
    const { isArangoDuplicateName } = require('../../shared-lib/arango-duplicate-name');
    return assertSharedRule(isArangoDuplicateName);
  } catch (err) {
    // The image spelling failed. Only a MISSING FILE counts as "try the
    // other spelling" — a MODULE_NOT_FOUND raised INSIDE the module (one
    // of its own dependencies) is the real cause, so it is reported
    // instead of falling back to the checkout copy and hiding it.
    if (!isMissingModule(err, '../../shared-lib/arango-duplicate-name')) throw err;
    try {
      // eslint-disable-next-line local/no-runtime-unresolvable-shared-path -- the CHECKOUT spelling, deliberately the fallback; the image carries `shared-lib`, never `shared/lib`.
      const { isArangoDuplicateName } = require('../../../shared/lib/arango-duplicate-name');
      return assertSharedRule(isArangoDuplicateName);
    } catch (fallbackErr) {
      // The checkout spelling failed too. The two spellings are DIFFERENT
      // files at runtime (components/CLAUDE.md), so a missing dependency
      // INSIDE the module is its own failure and wins. Otherwise the
      // ORIGINAL error is: it names the path that failed FIRST (the image's
      // `shared-lib`), which is what a broken image has to hear.
      if (!isMissingModule(fallbackErr, '../../../shared/lib/arango-duplicate-name')) throw fallbackErr;
      throw err;
    }
  }
}

const isArangoDuplicateName = loadIsArangoDuplicateName();

// Redirect all console output to both console and log file
const logBuffer = [];

function logToFile(message) {
  logBuffer.push(`${new Date().toISOString()}: ${message}`);
}

// Override console methods to capture all output
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

console.log = function (...args) {
  const message = args.join(' ');
  originalLog(...args);
  logToFile(`LOG: ${message}`);
};

console.error = function (...args) {
  const message = args.join(' ');
  originalError(...args);
  logToFile(`ERROR: ${message}`);
};

console.warn = function (...args) {
  const message = args.join(' ');
  originalWarn(...args);
  logToFile(`WARN: ${message}`);
};

class ArangoSchemaCreator {
  constructor(config) {
    this.databaseName = config.database; // Store for logging
    this.db = new Database({
      url: config.url,
      databaseName: this.databaseName,
      auth: config.auth
    });
  }

  async saveFullLog(outputPath) {
    await fs.writeFile(outputPath, logBuffer.join('\n'), 'utf8');
    originalLog(`Complete log saved to: ${outputPath}`);
  }

  convertSchemaFormat(schema) {
    // This function recursively cleans the schema rule to remove non-standard properties like "optional".
    function processProperties(properties) {
      if (!properties || typeof properties !== 'object') return properties;

      const newProperties = {};

      for (const [key, value] of Object.entries(properties)) {
        const newValue = { ...value };

        // Remove non-standard properties used for our custom format
        delete newValue.optional;
        delete newValue.default;

        // Recurse into nested objects
        if (newValue.type === 'object' && newValue.properties) {
          newValue.properties = processProperties(newValue.properties);
        }

        // Recurse into array items if they are objects
        if (
          newValue.type === 'array' &&
          newValue.items &&
          newValue.items.type === 'object' &&
          newValue.items.properties
        ) {
          newValue.items.properties = processProperties(newValue.items.properties);
        }

        newProperties[key] = newValue;
      }

      return newProperties;
    }

    // Deep clone the original schema rule to avoid modifying it
    const result = JSON.parse(JSON.stringify(schema));

    // Process properties to clean them up, but leave the 'required' array as is.
    if (result.properties) {
      result.properties = processProperties(result.properties);
    }

    return result;
  }

  async loadSchema(schemaPath) {
    const schemaContent = await fs.readFile(schemaPath, 'utf8');
    return JSON.parse(schemaContent);
  }

  async createSchema(schema) {
    console.log(`Creating schema for database: ${this.databaseName}`);

    try {
      await this.createCollections(schema.collections);
      await this.createIndexes(schema.collections);
      await this.createGraphs(schema.graphs);
      await this.createViews(schema.views);
      await this.createAnalyzers(schema.analyzers);
      await this.createFunctions(schema.functions);

      console.log('Schema creation completed successfully');
      await this.saveFullLog('./schema-creation-complete-log.txt');
    } catch (error) {
      console.error(`Error during schema creation: ${error.message}`);
      console.error(`Error stack: ${error.stack}`);
      await this.saveFullLog('./schema-creation-complete-log.txt');
      throw error;
    }
  }

  async createCollections(collections) {
    console.log('Creating collections...');

    for (const collectionSchema of collections) {
      try {
        const collection = this.db.collection(collectionSchema.name);

        const options = {
          type: collectionSchema.type === 'edge' ? 3 : 2,
          waitForSync: collectionSchema.properties.waitForSync,
          keyOptions: collectionSchema.properties.keyOptions
        };

        // Add cluster options if available
        if (collectionSchema.properties.shardKeys) {
          options.shardKeys = collectionSchema.properties.shardKeys;
          options.numberOfShards = collectionSchema.properties.numberOfShards;
          options.shardingStrategy = collectionSchema.properties.shardingStrategy;
          options.distributeShardsLike = collectionSchema.properties.distributeShardsLike;
          options.replicationFactor = collectionSchema.properties.replicationFactor;
          options.minReplicationFactor = collectionSchema.properties.minReplicationFactor;
        }

        // Add computed values if available
        if (collectionSchema.properties.computedValues && collectionSchema.properties.computedValues.length > 0) {
          options.computedValues = collectionSchema.properties.computedValues;
        }

        // Add schema validation if available
        if (collectionSchema.properties.schema && collectionSchema.properties.schema.rule) {
          try {
            console.log(`  Processing schema for ${collectionSchema.name}`);

            // Convert schema format to ArangoDB format
            const convertedSchemaRule = this.convertSchemaFormat(collectionSchema.properties.schema.rule);
            console.log(`  Converted schema rule:`, JSON.stringify(convertedSchemaRule, null, 2));

            options.schema = {
              rule: convertedSchemaRule,
              level: collectionSchema.properties.schema.level || 'none',
              message: collectionSchema.properties.schema.message || 'Document does not match schema'
            };

            console.log(`  Adding schema validation to ${collectionSchema.name}`);
          } catch (schemaError) {
            console.error(`  Schema conversion failed for ${collectionSchema.name}: ${schemaError.message}`);
            console.log(`  Creating collection without schema validation`);
          }
        } else {
          console.log(`  No schema validation for ${collectionSchema.name}`);
        }

        await collection.create(options);
        console.log(`Created collection: ${collectionSchema.name}`);
      } catch (error) {
        if (isArangoDuplicateName(error)) {
          // Collection already exists
          console.log(`Collection already exists: ${collectionSchema.name}`);
        } else {
          console.error(`Error creating collection ${collectionSchema.name}: ${error.message}`);
          console.error(`Error details:`, JSON.stringify(error, null, 2));
          throw error;
        }
      }
    }
  }

  async createIndexes(collections) {
    console.log('Creating indexes...');

    for (const collectionSchema of collections) {
      const collection = this.db.collection(collectionSchema.name);

      for (const indexSchema of collectionSchema.indexes) {
        // Skip creating edge indexes as ArangoDB manages them automatically
        if (indexSchema.type === 'edge') {
          console.log(`Skipping managed edge index on ${collectionSchema.name}`);
          continue;
        }

        try {
          const indexOptions = {
            type: indexSchema.type,
            fields: indexSchema.fields,
            unique: indexSchema.unique,
            sparse: indexSchema.sparse,
            deduplicate: indexSchema.deduplicate
          };

          // Add type-specific options
          if (indexSchema.name) indexOptions.name = indexSchema.name;
          if (indexSchema.selectivityEstimate !== undefined)
            indexOptions.selectivityEstimate = indexSchema.selectivityEstimate;
          if (indexSchema.estimates !== undefined) indexOptions.estimates = indexSchema.estimates;
          if (indexSchema.minLength !== undefined) indexOptions.minLength = indexSchema.minLength;
          if (indexSchema.geoJson !== undefined) indexOptions.geoJson = indexSchema.geoJson;
          if (indexSchema.constraint !== undefined) indexOptions.constraint = indexSchema.constraint;
          if (indexSchema.expireAfter !== undefined) indexOptions.expireAfter = indexSchema.expireAfter;
          if (indexSchema.cacheEnabled !== undefined) indexOptions.cacheEnabled = indexSchema.cacheEnabled;
          if (indexSchema.storedValues && indexSchema.storedValues.length > 0)
            indexOptions.storedValues = indexSchema.storedValues;
          if (indexSchema.inBackground !== undefined) indexOptions.inBackground = indexSchema.inBackground;

          await collection.ensureIndex(indexOptions);
          console.log(`Created index on ${collectionSchema.name}: ${indexSchema.fields.join(', ')}`);
        } catch (error) {
          console.error(`Error creating index on ${collectionSchema.name}: ${error.message}`);
        }
      }
    }
  }

  async createGraphs(graphs) {
    console.log('Creating graphs...');
    if (!graphs || !Array.isArray(graphs)) return;

    for (const graphSchema of graphs) {
      try {
        const graph = this.db.graph(graphSchema.name);
        const edgeDefs = Array.isArray(graphSchema.edgeDefinitions) ? graphSchema.edgeDefinitions : [];
        const orphanColls = Array.isArray(graphSchema.orphanCollections) ? graphSchema.orphanCollections : [];

        const graphOptions = {};
        if (graphSchema.isSmart) {
          graphOptions.isSmart = true;
          if (graphSchema.options) {
            graphOptions.options = graphSchema.options;
          }
        }

        await graph.create({ edgeDefinitions: edgeDefs, orphanCollections: orphanColls, ...graphOptions });
        console.log(`Created graph: ${graphSchema.name}`);
      } catch (error) {
        if (isArangoDuplicateName(error)) {
          // Graph already exists — ERROR_GRAPH_DUPLICATE (errorNum 1925,
          // HTTP 409), read by the shared rule (#2652)
          console.log(`Graph already exists: ${graphSchema.name}`);
        } else {
          console.error(`Error creating graph ${graphSchema.name}:`, error.message);
        }
      }
    }
  }

  async createViews(views) {
    console.log('Creating views...');
    if (!views || !Array.isArray(views)) return;

    for (const viewSchema of views) {
      try {
        const view = this.db.view(viewSchema.name);
        await view.create(viewSchema.properties, viewSchema.type);
        console.log(`Created view: ${viewSchema.name}`);
      } catch (error) {
        if (isArangoDuplicateName(error)) {
          // View already exists
          console.log(`View already exists: ${viewSchema.name}`);
        } else {
          console.error(`Error creating view ${viewSchema.name}:`, error);
        }
      }
    }
  }

  async createAnalyzers(analyzers) {
    console.log('Creating analyzers...');
    if (!analyzers || !Array.isArray(analyzers)) return;

    for (const analyzerSchema of analyzers) {
      try {
        await this.db.request({
          method: 'POST',
          path: '/_api/analyzer',
          body: {
            name: analyzerSchema.name,
            type: analyzerSchema.type,
            properties: analyzerSchema.properties,
            features: analyzerSchema.features
          }
        });
        console.log(`Created analyzer: ${analyzerSchema.name}`);
      } catch (error) {
        // There is NO duplicate-analyzer answer to classify (#2652): the
        // server re-creates an identical analyzer successfully (HTTP 200,
        // 3.12 RestAnalyzerHandler) and a conflicting redefinition answers
        // errorNum 10 — a fault, honestly logged. The dead arm here tested
        // `error.code === 1650` (ERROR_TRANSACTION_INTERNAL): the HTTP
        // status field against an error number, unreachable by shape.
        console.error(`Error creating analyzer ${analyzerSchema.name}:`, error);
      }
    }
  }

  async createFunctions(functions) {
    console.log('Creating AQL functions...');
    if (!functions || !Array.isArray(functions)) return;

    for (const functionSchema of functions) {
      try {
        await this.db.request({
          method: 'POST',
          path: '/_api/aqlfunction',
          body: {
            name: functionSchema.name,
            code: functionSchema.code,
            isDeterministic: functionSchema.isDeterministic
          }
        });
        console.log(`Created function: ${functionSchema.name}`);
      } catch (error) {
        // There is NO duplicate-function answer to classify (#2652): the
        // server REPLACES an existing function (HTTP 200, isNewlyCreated
        // false, 3.12 RestAqlUserFunctionsHandler). The dead arm here
        // tested `error.code === 1582` (ERROR_QUERY_FUNCTION_NOT_FOUND) —
        // the HTTP status field against an error number, unreachable.
        console.error(`Error creating function ${functionSchema.name}:`, error);
      }
    }
  }
}

/**
 * Helper function to ask a question in the console.
 * @param {string} query The question to ask the user.
 * @returns {Promise<string>} The user's answer.
 */
function askQuestion(query) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) =>
    rl.question(query, (ans) => {
      rl.close();
      resolve(ans);
    })
  );
}

// Main execution block
async function main() {
  const schemaPath = process.argv[2] || './arango-schema.json';

  // Read configuration from environment variables, with defaults
  const config = {
    url: process.env.ARANGO_URL || 'http://127.0.0.1:8529',
    database: process.env.ARANGO_DATABASE || 'node-services',
    auth: {
      username: process.env.ARANGO_USER || 'root',
      password: process.env.ARANGO_PASSWORD || 'your-database-password'
    }
  };

  // --- Confirmation Prompt ---
  console.log('--- Database Schema Creator ---');
  console.log('This script will apply a schema to an ArangoDB database.');
  console.log('\nDatabase configuration to be used:');
  console.log(`  URL:      ${config.url}`);
  console.log(`  Database: ${config.database}`);
  console.log(`  User:     ${config.auth.username}`);

  const answer = await askQuestion('\nAre you sure you want to proceed with these settings? (Y/n) ');

  if (answer.toLowerCase() !== 'y') {
    console.log('Operation cancelled by user. Exiting.');
    process.exit(0);
  }
  // --- End Confirmation Prompt ---

  const creator = new ArangoSchemaCreator(config);

  try {
    const schema = await creator.loadSchema(schemaPath);
    await creator.createSchema(schema);

    console.log('\nSchema creation completed!');
  } catch (error) {
    console.error('Schema creation failed:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(console.error);
}

module.exports = ArangoSchemaCreator;
