const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('yaml');
const dotenv = require('dotenv');
const chalk = require('chalk');
const micromatch = require('micromatch');
const { expandHome } = require('./ssh-auth');

/**
 * Parse the config file (YAML or JSON) and load .env variables.
 * Returns the raw parsed config without branch resolution or validation.
 */
function parseConfigFile(configPath) {
    dotenv.config({ quiet: true });

    const resolvedPath = path.resolve(process.cwd(), configPath);

    if (!fs.existsSync(resolvedPath)) {
        throw new Error(`Configuration file not found at ${resolvedPath}`);
    }

    const fileContents = fs.readFileSync(resolvedPath, 'utf8');
    try {
        return resolvedPath.endsWith('.json')
            ? JSON.parse(fileContents)
            : yaml.parse(fileContents);
    } catch (error) {
        throw new Error(`Failed to parse config file: ${error.message}`);
    }
}

/**
 * Resolve branch-specific config if the file uses multi-branch layout.
 * Returns null if the branch isn't mapped (and force is false).
 */
function resolveBranchConfig(rawConfig, branch, force) {
    if (!rawConfig.branches || typeof rawConfig.branches !== 'object') {
        // Flat config — no branch resolution needed
        return rawConfig;
    }

    const { branches, ...defaults } = rawConfig;

    // Try exact match first, then glob/wildcard match
    let branchConfig = branches[branch];
    if (!branchConfig) {
        const matchedKey = Object.keys(branches).find(
            pattern => micromatch.isMatch(branch, pattern)
        );
        branchConfig = matchedKey ? branches[matchedKey] : null;
    }

    if (!branchConfig && !force) {
        // Branch not mapped and --force not used → signal skip
        return null;
    }

    // Shallow merge: branch overrides win over top-level defaults
    const resolved = { ...defaults, ...(branchConfig || {}) };
    resolved._branch = branch;
    return resolved;
}

/**
 * Look up the settings that ~/.ssh/config holds for a host.
 * Keys are lowercased because OpenSSH keywords are case-insensitive.
 */
function readSSHConfig(sshDir, host) {
    const sshConfigPath = path.join(sshDir, 'config');
    if (!fs.existsSync(sshConfigPath)) return {};

    try {
        const SSHConfig = require('ssh-config');
        return SSHConfig
            .parse(fs.readFileSync(sshConfigPath, 'utf8'))
            .compute(host, { ignoreCase: true });
    } catch (err) {
        console.warn(chalk.yellow(`  ⚠ Could not parse ~/.ssh/config: ${err.message}`));
        return {};
    }
}

/**
 * Pick the SSH agent socket: IdentityAgent from ~/.ssh/config, or else the
 * system default. The agent may still turn out to be empty or unreachable.
 */
function resolveAgentSocket(identityAgent) {
    if (identityAgent && identityAgent.toLowerCase() === 'none') return null;
    if (identityAgent && identityAgent !== 'SSH_AUTH_SOCK') {
        return identityAgent.startsWith('$')
            ? process.env[identityAgent.replace(/^\$\{?|\}$/g, '')]
            : expandHome(identityAgent.replace(/%d/g, () => os.homedir()));
    }
    return process.env.SSH_AUTH_SOCK
        || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : null);
}

/**
 * For SFTP connections, fill in missing settings from the system's native SSH
 * setup and collect every key source that could authenticate the connection.
 * The sources are tried in turn on connect (see ssh-auth.js).
 */
function resolveSSHDefaults(config) {
    if (config.protocol !== 'sftp') return;

    const sshDir = path.join(os.homedir(), '.ssh');
    const host = String(config.server);
    const hostEntry = readSSHConfig(sshDir, host);

    if (hostEntry.hostname) {
        config.server = hostEntry.hostname.replace(/%h/g, () => host);
    }
    if (hostEntry.user && !config.user) {
        config.user = hostEntry.user;
    }
    if (hostEntry.port && !config.port) {
        config.port = parseInt(hostEntry.port, 10);
    }

    // A .pub IdentityFile stands for its private key, which may live only in the agent.
    // Missing files are kept so that a failed login can name them.
    config._identityFiles = [].concat(hostEntry.identityfile || [])
        .map(keyPath => expandHome(keyPath.replace(/\.pub$/, ''))
            .replace(/%d/g, () => os.homedir())
            .replace(/%h/g, () => config.server));

    config._agent = resolveAgentSocket(hostEntry.identityagent);

    config._defaultKeys = ['id_ed25519', 'id_rsa', 'id_ecdsa']
        .map(keyName => path.join(sshDir, keyName))
        .filter(keyPath => fs.existsSync(keyPath) && !config._identityFiles.includes(keyPath));
}

/**
 * Validate and normalize a resolved config object.
 * Handles credential loading, defaults, and hook validation.
 */
function validateAndNormalize(config) {
    const requiredFields = ['server', 'protocol', 'remote_dir'];
    for (const field of requiredFields) {
        if (!config[field]) {
            throw new Error(`Missing required configuration field: '${field}'`);
        }
    }

    const validProtocols = ['ftp', 'ftps', 'sftp'];
    if (!validProtocols.includes(config.protocol)) {
        throw new Error(`Invalid protocol '${config.protocol}'. Must be one of: ${validProtocols.join(', ')}`);
    }

    // Inject credentials from environment — env always takes priority over config file
    // Per-branch password_env overrides the default DEPLOY_PASSWORD env var name
    const passwordEnvVar = config.password_env || 'DEPLOY_PASSWORD';
    const envPassword = process.env[passwordEnvVar];
    const envPrivateKey = process.env.DEPLOY_PRIVATE_KEY_PATH;

    if (envPassword) {
        config.password = envPassword;
    } else if (config.password_env) {
        // password_env was specified but the env var is empty/missing
        console.warn(chalk.yellow(`⚠ Warning: ${passwordEnvVar} is not set in .env but 'password_env' references it.`));
    } else if (config.password) {
        // fix: audit issue #14 — warn when password is read from YAML to prevent accidental commit
        console.warn(chalk.yellow('⚠ Warning: DEPLOY_PASSWORD is not set in .env. Reading password from config file. This is insecure — add DEPLOY_PASSWORD to your .env file instead!'));
    }

    if (envPrivateKey) {
        config.privateKeyPath = envPrivateKey;
    }

    // For SFTP: try native SSH auth before erroring on missing credentials
    resolveSSHDefaults(config);

    if (!config.user && config.protocol === 'sftp') {
        config.user = os.userInfo().username;
        console.log(chalk.dim(`  Using system username: ${config.user}`));
    }
    if (!config.user) {
        throw new Error("Missing required configuration field: 'user'");
    }

    const hasNativeSSHAuth = config.protocol === 'sftp'
        && (config._agent || config._identityFiles.length > 0 || config._defaultKeys.length > 0);
    if (!config.password && !config.privateKeyPath && !hasNativeSSHAuth) {
        throw new Error('No credentials provided. Set DEPLOY_PASSWORD or DEPLOY_PRIVATE_KEY_PATH in a .env file.');
    }

    // SFTP has no notion of `~`; relative paths already start at the login directory
    if (config.protocol === 'sftp') {
        config.remote_dir = config.remote_dir.replace(/^~(?=$|\/)/, '.');
    }

    config.port = config.port || (config.protocol === 'sftp' ? 22 : 21);
    config.exclude = config.exclude || ['.env', 'local-git-deploy.yml', 'local-git-deploy.json'];
    config.local_dir = path.resolve(process.cwd(), config.local_dir || './');
    config.insecure = config.insecure || false;

    // Validate hook arrays (pre_deploy / post_deploy)
    for (const hookKey of ['pre_deploy', 'post_deploy']) {
        if (config[hookKey]) {
            if (!Array.isArray(config[hookKey])) {
                throw new Error(`'${hookKey}' must be an array of commands or {script: path} objects.`);
            }
            for (const entry of config[hookKey]) {
                if (typeof entry !== 'string' && (!entry || typeof entry.script !== 'string')) {
                    throw new Error(
                        `Invalid ${hookKey} entry: ${JSON.stringify(entry)}. ` +
                        `Must be a command string or { script: "./path.sh" }`
                    );
                }
            }
        }
    }

    return config;
}

/**
 * Full config loading pipeline for backward compatibility.
 * Parses file, optionally resolves branch config, then validates.
 */
function loadConfig(configPath, branchInfo) {
    const rawConfig = parseConfigFile(configPath);

    let resolved;
    if (branchInfo && branchInfo.branch) {
        resolved = resolveBranchConfig(rawConfig, branchInfo.branch, branchInfo.force);
        if (resolved === null) return null;
    } else {
        resolved = rawConfig;
    }

    return validateAndNormalize(resolved);
}

module.exports = { parseConfigFile, resolveBranchConfig, validateAndNormalize, loadConfig };
