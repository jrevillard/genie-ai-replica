const fs = require('fs');
const path = require('path');
const { parseEnvTemplate } = require('./parse-env');
const { parseComposeServiceContracts } = require('./parse-compose');
const { parseEnvTemplateVarNames, readFileOrThrow, stripCommentLines } = require('./parse-env-template');

/**
 * The namespace of the knobs the retrieval services read from their
 * environment.
 *
 * The deployment (docker-compose.yaml, deploy/ansible/templates/env.j2) and
 * the code that reads the knobs (components/retrieval-service) must agree on
 * the name of every knob. When the two drift apart, the deployment sets a
 * variable no service reads: the operator changes it, the service ignores
 * it, and nothing reports the mismatch. The label-filter strategy knob was
 * inert for that reason.
 */
const RETRIEVER_ENV_PREFIX = 'RETRIEVER_';

/**
 * The retrieval service: the compose service that runs it and the source
 * directory (relative to the repository root) that reads its environment.
 * A knob the sources read must reach the service's container.
 */
const RETRIEVER_COMPOSE_SERVICE = 'retrieval-service';
const RETRIEVER_SOURCE_DIR = path.join('components', 'retrieval-service', 'retrieval_service');

/**
 * Variables the OPEA service sets in its own process, not the deployment:
 * the retriever reads RETRIEVER_TYPE to label its query type, and no
 * deployment file carries it.
 */
const FRAMEWORK_VARS = new Set(['RETRIEVER_TYPE']);

/**
 * Python environment reads: os.getenv("X"), os.environ.get("X"), and
 * os.environ["X"] when the statement is not an assignment. The retrieval
 * service reads its knobs through the mapping its config loader is handed
 * (`source.get("X")`); that receiver is anchored, so a look-alike such as
 * `env_source.get` is not read as one.
 */
const PYTHON_ENV_READ =
  /os\.getenv\(\s*['"]([A-Z0-9_]+)['"]|os\.environ\.get\(\s*['"]([A-Z0-9_]+)['"]|os\.environ\[\s*['"]([A-Z0-9_]+)['"]\s*\](?!\s*=)|(?<![\w.])source\s*\.\s*get\(\s*['"]([A-Z0-9_]+)['"]/g;

/** Directories of the overlay that hold tests, not production code. */
const NON_PRODUCTION_DIRS = new Set(['tests', 'contracts', '__pycache__']);

/**
 * Read a Python file, dropping the comments it holds.
 *
 * A commented-out statement is not code: it reads nothing. The reads are
 * found textually, so an env-var name inside a docstring still counts.
 *
 * @param {string} filePath - Path to the file
 * @returns {string} The content without its comment lines
 */
function readPythonWithoutComments(filePath) {
  return stripCommentLines(readFileOrThrow(filePath, 'overlay source file'));
}

/**
 * List the Python files of a directory that hold production code.
 *
 * @param {string} dir - The directory to walk
 * @returns {string[]} The file paths
 */
function collectPythonFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!NON_PRODUCTION_DIRS.has(entry.name)) {
        files.push(...collectPythonFiles(full));
      }
    } else if (entry.name.endsWith('.py')) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Collect the knob names the retrieval service reads, with the file that
 * reads each one.
 *
 * @param {string} repoRoot - The repository root directory
 * @returns {Map<string, string>} Each knob name and a file reading it
 */
function parseSourceEnvReads(repoRoot) {
  const reads = new Map();
  const dir = path.join(repoRoot, RETRIEVER_SOURCE_DIR);
  if (fs.existsSync(dir)) {
    for (const file of collectPythonFiles(dir)) {
      const content = readPythonWithoutComments(file);
      for (const match of content.matchAll(PYTHON_ENV_READ)) {
        const name = match[1] || match[2] || match[3] || match[4];
        if (name.startsWith(RETRIEVER_ENV_PREFIX) && !reads.has(name)) {
          reads.set(name, path.relative(repoRoot, file));
        }
      }
    }
  }
  return reads;
}

/**
 * Check that the deployment and the retrieval service agree on every knob.
 *
 * @param {{ composeFile: string, ansibleEnvFile: string, envTemplateFile: string, repoRoot: string }} input - The files to check
 * @returns {{ errors: string[], deliveredToRetriever: Set<string>, codeNames: Set<string> }}
 */
function validateRetrieverEnvCoverage({ composeFile, ansibleEnvFile, envTemplateFile, repoRoot }) {
  const errors = [];

  const contracts = parseComposeServiceContracts(composeFile);
  const deliveredAnywhere = new Set(contracts.flatMap((contract) => contract.envVars));
  const retrieverContract = contracts.find((contract) => contract.service === RETRIEVER_COMPOSE_SERVICE);
  const deliveredToRetriever = new Set(retrieverContract ? retrieverContract.envVars : []);

  // The Ansible template renders the variables it configures; the env
  // template names the variables an operator uncomments for a local
  // deployment.
  const configured = parseEnvTemplateVarNames(ansibleEnvFile, RETRIEVER_ENV_PREFIX);
  for (const variable of parseEnvTemplate(envTemplateFile).variables) {
    if (variable.name.startsWith(RETRIEVER_ENV_PREFIX)) {
      configured.add(variable.name);
    }
  }

  const reads = parseSourceEnvReads(repoRoot);

  for (const name of deliveredToRetriever) {
    if (name.startsWith(RETRIEVER_ENV_PREFIX) && !reads.has(name)) {
      errors.push(
        `${name} reaches the ${RETRIEVER_COMPOSE_SERVICE} container but no service on the retrieval path reads it (the knob is inert)`
      );
    }
  }

  for (const name of configured) {
    const file = reads.get(name);
    if (file && !deliveredToRetriever.has(name)) {
      errors.push(
        `${name} is configured by the deployment and read by ${file}, but no compose service passes it to the ${RETRIEVER_COMPOSE_SERVICE} container (the knob is inert)`
      );
    }
  }

  for (const [name, file] of reads) {
    if (!FRAMEWORK_VARS.has(name) && !deliveredAnywhere.has(name) && !configured.has(name)) {
      errors.push(`${name} is read by ${file} but set by no deployment file (the knob cannot be set)`);
    }
  }

  return {
    errors,
    deliveredToRetriever,
    codeNames: new Set(reads.keys())
  };
}

module.exports = {
  validateRetrieverEnvCoverage
};
