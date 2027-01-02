#!/usr/bin/env node

/**
 * VinuChain Lists - Unified Validation Script
 * Validates tokens and contracts in the vinuchain-lists repository
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const {
  MAX_TOKENS,
  MAX_PROJECTS,
  MAX_CONTRACTS_PER_PROJECT,
  RECOMMENDED_MAX_DECIMALS,
  EXIT_CODES,
} = require('./utils/constants');

const { safeReadJSON, loadSchema } = require('./utils/safe-json');
const { exitWhenPrinted } = require('./utils/exit');

const {
  validateTokenAddress,
  validateEIP55Checksum,
  validateAddressDirectory,
} = require('./utils/address-validator');

const { validateURLs } = require('./utils/url-validator');
const { createTokenCollisionCheck } = require('./utils/look-alike');

const {
  validateContractName,
  safePathJoin,
  safeReadFile,
  safeReadDir,
  isDirectory,
} = require('./utils/file-utils');

const { validateEmail } = require('./validators/email-validator');
const { validateABI } = require('./validators/abi-validator');
const { validateSolidityFile } = require('./validators/solidity-validator');
const { validateLogo } = require('./validators/logo-validator');

const logger = require('./utils/logger');

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);

const tokenSchema = loadSchema(
  path.join(__dirname, '../schemas/token.schema.json'),
  'Token Schema'
);
const contractSchema = loadSchema(
  path.join(__dirname, '../schemas/contract.schema.json'),
  'Contract Schema'
);

const validateTokenSchema = ajv.compile(tokenSchema);
const validateContractSchema = ajv.compile(contractSchema);

// Track all addresses to detect duplicates. Keys are `${chainId}:${address}`
// so the same EVM address legitimately deployed on both testnet (206) and
// mainnet (207) is not a false-positive duplicate, and cross-references can
// never match an entry from the wrong chain.
const allAddresses = new Set();
const tokenAddresses = new Map(); // "chainId:address" -> token data
const contractAddresses = new Map(); // "chainId:address" -> {project, contract}

function chainAddressKey(chainId, address) {
  return `${chainId}:${address}`;
}

// Stops the validation as a failed check (exit code 1). Any other error is fatal (2).
class CeilingError extends Error {}

/**
 * Validate all tokens in the repository
 * @param {string} tokensDir - Path to tokens directory
 * @returns {number} Number of valid tokens found
 */
function validateTokens(tokensDir) {
  logger.section('Validating Tokens');

  if (!fs.existsSync(tokensDir)) {
    logger.warn('Tokens directory not found');
    return 0;
  }

  const checkCollision = createTokenCollisionCheck(tokensDir, logger.warn);
  const dirResult = safeReadDir(tokensDir);
  if (!dirResult.success) {
    logger.error(`Failed to read tokens directory: ${dirResult.error}`);
    return 0;
  }

  const directoryErrors = [];
  const tokenDirs = dirResult.entries.filter(f => {
    const fullPath = path.join(tokensDir, f);
    if (!isDirectory(fullPath)) return false;

    const validation = validateAddressDirectory(f, tokensDir);
    if (!validation.valid) {
      directoryErrors.push(validation.error);
      return false;
    }

    return true;
  });

  // Report malformed names even if the ceiling stops us before sorting or reading valid entries.
  for (const error of directoryErrors.sort()) logger.error(error);

  // DoS bound on whole-repo validation.
  // This guards against an attacker committing thousands of token directories,
  // not against legitimate batch size — validate.js always validates the entire
  // tree. If this fires, the registry has grown past its safety ceiling and the
  // bound in scripts/utils/constants.js should be raised deliberately.
  if (tokenDirs.length > MAX_TOKENS) {
    throw new CeilingError(
      `Token count ${tokenDirs.length} exceeds the validation safety ceiling ` +
      `(MAX_TOKENS=${MAX_TOKENS}). This is a DoS bound on whole-repo validation, ` +
      'not a per-PR limit; raise MAX_TOKENS in scripts/utils/constants.js if the ' +
      'registry has legitimately grown this large.'
    );
  }

  let tokenCount = 0;

  // Use a stable address order so the same listing is named first in duplicate diagnostics.
  for (const addressDir of tokenDirs.sort()) {
    const pathResult = safePathJoin(tokensDir, addressDir, `${addressDir}.json`);
    if (!pathResult.valid) {
      logger.error(pathResult.error);
      continue;
    }

    const tokenPath = pathResult.path;

    let tokenData;
    try {
      tokenData = safeReadJSON(tokenPath);
    } catch (e) {
      logger.error(`Failed to read ${addressDir}.json: ${e.message}`);
      continue;
    }

    if (!validateTokenSchema(tokenData)) {
      logger.error(`Schema validation failed for ${addressDir}.json`);
      validateTokenSchema.errors.forEach(err => {
        logger.error(`  ${err.instancePath} ${err.message}`);
      });
      continue;
    }

    const addressValidation = validateTokenAddress(
      tokenData.address,
      addressDir,
      tokenData.symbol
    );
    if (!addressValidation.valid) {
      logger.error(addressValidation.error);
      continue;
    }

    // Validate URLs with SSRF protection
    // Note: 'support' is email field, not URL, so excluded from this check
    const urlFields = ['logoURI', 'website', 'github', 'twitter', 'telegram', 'discord', 'coingecko', 'coinmarketcap'];
    const urlValidation = validateURLs(tokenData, urlFields);
    if (!urlValidation.valid) {
      urlValidation.errors.forEach(err => logger.error(`  ${err}`));
      continue;
    }

    if (tokenData.support && /@/.test(tokenData.support)) {
      const emailValidation = validateEmail(tokenData.support, 'support email');
      if (!emailValidation.valid) {
        logger.error(`  ${emailValidation.error}`);
        continue;
      }
      if (emailValidation.warnings) {
        emailValidation.warnings.forEach(w => logger.warn(`  ${w}`));
      }
    }

    if (tokenData.decimals > RECOMMENDED_MAX_DECIMALS) {
      logger.warn(
        `  ${tokenData.symbol}: Unusual decimals (${tokenData.decimals}) - verify this is correct`
      );
    }

    const tokenDirPath = path.join(tokensDir, addressDir);
    const logoValidation = validateLogo(tokenDirPath, tokenData.address, tokenData.symbol);
    if (!logoValidation.valid) {
      logger.error(`  ${logoValidation.error}`);
      continue;
    }
    if (logoValidation.warnings) {
      logoValidation.warnings.forEach(w => logger.warn(`  ${w}`));
    }

    // Check for duplicate addresses (scoped per chain)
    if (allAddresses.has(chainAddressKey(tokenData.chainId, tokenData.address))) {
      logger.error(`Duplicate address found on chain ${tokenData.chainId}: ${tokenData.address}`);
      continue;
    }

    const collision = checkCollision(tokenData);
    if (collision) {
      logger.error(collision);
      continue;
    }

    allAddresses.add(chainAddressKey(tokenData.chainId, tokenData.address));
    tokenAddresses.set(chainAddressKey(tokenData.chainId, tokenData.address), tokenData);

    tokenCount++;
    logger.success(`${tokenData.symbol} (${tokenData.name}) - ${addressDir}`);
  }

  logger.info(`Total tokens validated: ${tokenCount}`);
  return tokenCount;
}

/**
 * Validate a single contract within a project
 * @param {Object} contract - Contract object from info.json
 * @param {string} projectSlug - Project directory name
 * @param {string} projectPath - Full path to project directory
 * @returns {boolean} True if contract is valid
 */
function validateContractFiles(contract, projectSlug, projectPath) {
  const nameValidation = validateContractName(contract.name);
  if (!nameValidation.valid) {
    logger.error(`  ${nameValidation.error}`);
    return false;
  }

  const artifactName = contract.artifact || contract.name;
  const artifactValidation = validateContractName(artifactName);
  if (!artifactValidation.valid) {
    logger.error(`  ${artifactValidation.error}`);
    return false;
  }

  const addressValidation = validateEIP55Checksum(contract.address, contract.name);
  if (!addressValidation.valid) {
    logger.error(`  ${addressValidation.error}`);
    return false;
  }

  // A token may share its address with one token contract on this chain.
  // Keep the first contract so cross-reference validation can check its project.
  const contractKey = chainAddressKey(contract.chainId, contract.address);
  const previous = contractAddresses.get(contractKey);
  if (previous || (tokenAddresses.has(contractKey) && contract.type !== 'token')) {
    const detail = previous
      ? `${projectSlug}/${contract.name} duplicates ${previous.project}/${previous.contract}`
      : contract.name;
    logger.error(`  Duplicate address found on chain ${contract.chainId}: ${contract.address} (${detail})`);
    return false;
  }

  allAddresses.add(contractKey);
  contractAddresses.set(contractKey, { project: projectSlug, contract: contract.name });

  const solPathResult = safePathJoin(projectPath, `${artifactName}.sol`);
  const abiPathResult = safePathJoin(projectPath, `${artifactName}_abi.json`);

  if (!solPathResult.valid) {
    logger.error(`  ${solPathResult.error}`);
    return false;
  }

  if (!abiPathResult.valid) {
    logger.error(`  ${abiPathResult.error}`);
    return false;
  }

  const solPath = solPathResult.path;
  const abiPath = abiPathResult.path;

  const solReadResult = safeReadFile(solPath);
  if (!solReadResult.success) {
    logger.error(`  Missing ${artifactName}.sol: ${solReadResult.error}`);
    return false;
  }

  const solValidation = validateSolidityFile(solReadResult.content, artifactName);
  if (!solValidation.valid) {
    logger.error(`  ${artifactName}.sol: ${solValidation.error}`);
    return false;
  }

  if (solValidation.warnings && solValidation.warnings.length > 0) {
    solValidation.warnings.forEach(w => logger.warn(`  ${artifactName}.sol: ${w}`));
  }

  let abi;
  try {
    abi = safeReadJSON(abiPath);
  } catch (e) {
    logger.error(`  Cannot read ${artifactName}_abi.json: ${e.message}`);
    return false;
  }

  const abiValidation = validateABI(abi, artifactName);
  if (!abiValidation.valid) {
    logger.error(`  ${abiValidation.error}`);
    return false;
  }

  if (abiValidation.warnings && abiValidation.warnings.length > 0) {
    abiValidation.warnings.forEach(w => logger.warn(`  ${w}`));
  }

  const artifactSuffix = contract.artifact ? ` [artifact: ${contract.artifact}]` : '';
  logger.success(`  ${contract.type}: ${contract.name} (${contract.address})${artifactSuffix}`);
  return true;
}

/**
 * Validate all contract projects in the repository
 * @param {string} contractsDir - Path to contracts directory
 * @returns {{projectCount: number, contractCount: number}} Validation results
 */
function validateContracts(contractsDir) {
  logger.section('Validating Contracts');

  if (!fs.existsSync(contractsDir)) {
    logger.warn('Contracts directory not found');
    return { projectCount: 0, contractCount: 0 };
  }

  const dirResult = safeReadDir(contractsDir);
  if (!dirResult.success) {
    logger.error(`Failed to read contracts directory: ${dirResult.error}`);
    return { projectCount: 0, contractCount: 0 };
  }

  const projectDirs = dirResult.entries.filter(f => {
    const fullPath = path.join(contractsDir, f);
    return isDirectory(fullPath);
  });

  // DoS bound on whole-repo validation. See the MAX_TOKENS note above — this
  // is a safety ceiling, not a per-PR batch limit.
  if (projectDirs.length > MAX_PROJECTS) {
    throw new CeilingError(
      `Project count ${projectDirs.length} exceeds the validation safety ceiling ` +
      `(MAX_PROJECTS=${MAX_PROJECTS}). Raise MAX_PROJECTS in scripts/utils/constants.js ` +
      'if the registry has legitimately grown this large.'
    );
  }

  let projectCount = 0;
  let contractCount = 0;

  for (const projectSlug of projectDirs.sort()) {
    const projectPath = path.join(contractsDir, projectSlug);
    const infoPath = path.join(projectPath, 'info.json');

    logger.info(`Project: ${projectSlug}`);

    let projectData;
    try {
      projectData = safeReadJSON(infoPath);
    } catch (e) {
      logger.error(`  Failed to read info.json: ${e.message}`);
      continue;
    }

    if (!validateContractSchema(projectData)) {
      logger.error(`  Schema validation failed for ${projectSlug}/info.json`);
      validateContractSchema.errors.forEach(err => {
        logger.error(`    ${err.instancePath} ${err.message}`);
      });
      continue;
    }

    const projectUrlFields = ['website', 'github', 'twitter', 'telegram', 'discord'];
    const urlValidation = validateURLs(projectData, projectUrlFields);
    if (!urlValidation.valid) {
      urlValidation.errors.forEach(err => logger.error(`  ${err}`));
      continue;
    }

    if (projectData.contact) {
      const emailValidation = validateEmail(projectData.contact, 'contact email');
      if (!emailValidation.valid) {
        logger.error(`  ${emailValidation.error}`);
        continue;
      }
      if (emailValidation.warnings) {
        emailValidation.warnings.forEach(w => logger.warn(`  ${w}`));
      }
    }

    if (projectData.contracts.length > MAX_CONTRACTS_PER_PROJECT) {
      logger.error(
        `  Too many contracts in ${projectSlug}: ${projectData.contracts.length} ` +
        `(max: ${MAX_CONTRACTS_PER_PROJECT})`
      );
      continue;
    }

    let projectValid = true;

    // Check for duplicate contract names within project.
    // Scoped per chain and generation: a legacy-YYYY-MM row deliberately
    // shares its name with the current deployment it was superseded by.
    const contractNames = new Set();
    for (const contract of projectData.contracts) {
      const nameKey = `${contract.chainId}:${contract.generation || 'current'}:${contract.name}`;
      if (contractNames.has(nameKey)) {
        logger.warn(`  Duplicate contract name in ${projectSlug}: ${contract.name} (multiple deployments)`);
      }
      contractNames.add(nameKey);
    }
    for (const contract of projectData.contracts) {
      const contractValid = validateContractFiles(contract, projectSlug, projectPath);
      if (contractValid) {
        contractCount++;
      } else {
        projectValid = false;
      }
    }

    if (projectValid) {
      projectCount++;
    }
  }

  logger.info(`Total projects validated: ${projectCount}`);
  logger.info(`Total contract files validated: ${contractCount}`);

  return { projectCount, contractCount };
}

/**
 * Perform cross-reference validation between tokens and contracts
 * @param {string} contractsDir - Path to contracts directory
 */
function validateCrossReferences(contractsDir) {
  logger.section('Cross-Reference Validation');

  // Check if tokens with "project" field reference valid projects
  for (const [_address, tokenData] of tokenAddresses) {
    if (tokenData.project) {
      const projectPath = path.join(contractsDir, tokenData.project);
      if (!fs.existsSync(projectPath)) {
        logger.error(
          `Token ${tokenData.symbol} references non-existent project: ${tokenData.project}`
        );
      } else {
        logger.success(
          `Token ${tokenData.symbol} correctly references project: ${tokenData.project}`
        );
      }
    }
  }

  // Check if contract addresses that are also tokens have project reference.
  // Both maps are keyed "chainId:address", so the match is chain-exact.
  for (const [key, contractInfo] of contractAddresses) {
    if (tokenAddresses.has(key)) {
      const tokenData = tokenAddresses.get(key);
      const address = key.slice(key.indexOf(':') + 1);

      if (!tokenData.project) {
        logger.error(
          `Token ${tokenData.symbol} (${address}) has a contract in ${contractInfo.project} ` +
          'but missing "project" field'
        );
      } else if (tokenData.project !== contractInfo.project) {
        logger.error(
          `Token ${tokenData.symbol} references project "${tokenData.project}" ` +
          `but contract is in "${contractInfo.project}"`
        );
      }
    }
  }
}

function main() {
  logger.info('Validating VinuChain Lists Repository');

  const tokensDir = path.join(__dirname, '../tokens');
  const contractsDir = path.join(__dirname, '../contracts');

  const tokenCount = validateTokens(tokensDir);

  const { projectCount, contractCount } = validateContracts(contractsDir);

  validateCrossReferences(contractsDir);

  // registry/*.json and labels/labels.json against their schemas
  validateRegistrySources();

  logger.summary();

  const { errors, warnings } = logger.getCounters();

  logger.info('Repository Statistics');
  logger.info(`Total tokens: ${tokenCount}`);
  logger.info(`Total projects: ${projectCount}`);
  logger.info(`Total contracts: ${contractCount}`);
  logger.info(`Total unique addresses: ${allAddresses.size}`);

  if (errors > 0) {
    logger.error(`Validation failed with ${errors} error(s)`);
    exitWhenPrinted(EXIT_CODES.VALIDATION_ERROR);
  } else if (warnings > 0) {
    logger.warn(`Validation passed with ${warnings} warning(s)`);
    exitWhenPrinted(EXIT_CODES.SUCCESS);
  } else {
    logger.success('All validations passed!');
    exitWhenPrinted(EXIT_CODES.SUCCESS);
  }
}

/**
 * The registry sources (registry/*.json, labels/labels.json) against their schemas, the same
 * check validate:package runs, so a malformed source fails here too.
 */
function validateRegistrySources(root = path.join(__dirname, '..')) {
  logger.section('Validating Registry Files');
  const { checkSchemas, SOURCES } = require('./validators/package-validator');
  const errors = checkSchemas(root, { sourcesOnly: true });
  errors.forEach(e => logger.error(e));
  if (!errors.length) for (const [source] of SOURCES) logger.success(source);
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    logger.error(`FATAL ERROR: ${e.message}`);
    // The logger strips newlines, so that a value cannot forge a log line.
    e.stack.split('\n').forEach(line => logger.debug(line));
    exitWhenPrinted(e instanceof CeilingError ? EXIT_CODES.VALIDATION_ERROR : EXIT_CODES.FATAL_ERROR);
  }
}

module.exports = { validateTokens, validateContracts, validateCrossReferences, validateRegistrySources };
