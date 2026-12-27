const fs = require('fs');
const path = require('path');
const os = require('os');
const { createAgent, utils } = require('ssh2');

const AGENT_TIMEOUT_MS = 5000;

/** Expand a leading `~`, which Node's path functions leave untouched. */
function expandHome(filePath) {
    return filePath.replace(/^~(?=$|[\\/])/, () => os.homedir());
}

function displayPath(filePath) {
    const home = os.homedir() + path.sep;
    return filePath.startsWith(home) ? `~/${filePath.slice(home.length)}` : filePath;
}

/**
 * Read a private key and check that it can be used, so that an unusable key is
 * reported as skipped instead of aborting the whole connection.
 */
function loadKey(keyPath, passphrase) {
    const fullPath = path.resolve(process.cwd(), expandHome(keyPath));
    const label = `SSH key ${displayPath(fullPath)}`;

    let key;
    try {
        key = fs.readFileSync(fullPath);
    } catch (err) {
        return { label, error: err.code === 'ENOENT' ? 'file not found' : err.message };
    }

    const parsed = utils.parseKey(key, passphrase);
    if (parsed instanceof Error) {
        if (/no passphrase given/i.test(parsed.message)) {
            return { label, error: 'encrypted, and no passphrase was provided' };
        }
        return { label, error: parsed.message };
    }
    return { label, key };
}

/**
 * Count the keys an agent holds, giving up on one that does not answer so that
 * the other login methods can proceed.
 */
function countAgentKeys(agent) {
    return new Promise((resolve, reject) => {
        // Hold on to the socket: left open, it would keep the process running
        let stream;
        const probe = Object.create(agent);
        probe.getStream = cb => agent.getStream((err, agentStream) => {
            stream = agentStream;
            cb(err, agentStream);
        });

        const timer = setTimeout(() => {
            reject(new Error('no response'));
            if (stream) stream.destroy();
        }, AGENT_TIMEOUT_MS);

        probe.getIdentities((err, keys) => {
            clearTimeout(timer);
            if (err) reject(err);
            else resolve(keys.length);
        });
    });
}

/**
 * Build the ordered list of ways to authenticate. Like OpenSSH, every available
 * source is tried rather than betting on the first one that merely exists:
 *
 *   1. The explicit private key, or else IdentityFile entries from ~/.ssh/config
 *   2. The password
 *   3. Keys held by the SSH agent
 *   4. Default key files (only when no explicit private key is set)
 *
 * Returns { methods, skipped }, where `skipped` explains the unusable sources.
 */
async function buildAuthMethods(config) {
    const { user: username, password } = config;
    const methods = [];
    const skipped = [];

    const addKey = (keyPath) => {
        const { label, key, error } = loadKey(keyPath, password);
        if (error) {
            skipped.push(`${label} (${error})`);
        } else {
            methods.push({
                label,
                // The password doubles as the passphrase for encrypted keys
                auth: { type: 'publickey', username, key, passphrase: password },
            });
        }
    };

    if (config.privateKeyPath) {
        addKey(config.privateKeyPath);
    } else {
        (config._identityFiles || []).forEach(addKey);
    }

    if (password) {
        methods.push({ label: 'password', auth: { type: 'password', username, password } });
    }

    if (config._agent) {
        // Query the agent up front: ssh2 treats an unreachable agent as fatal
        try {
            const agent = createAgent(config._agent);
            if (await countAgentKeys(agent) > 0) {
                methods.push({ label: 'SSH agent', auth: { type: 'agent', username, agent } });
            } else {
                skipped.push('SSH agent (no keys loaded)');
            }
        } catch (err) {
            skipped.push(`SSH agent (${err.message})`);
        }
    }

    if (!config.privateKeyPath) {
        (config._defaultKeys || []).forEach(addKey);
    }

    return { methods, skipped };
}

/**
 * Create an ssh2 `authHandler` that walks through the methods in order, offering
 * only those the server currently accepts. Methods passed over stay available,
 * so multi-step logins (e.g. key + password) work in whichever order the server
 * wants. Labels of the attempted methods are appended to `tried`.
 */
function createAuthHandler(username, methods, tried) {
    const remaining = [...methods];
    let probed = false;

    return (methodsLeft) => {
        if (!probed) {
            // "none" makes the server reveal which methods it accepts
            probed = true;
            return { type: 'none', username };
        }

        const index = remaining.findIndex(({ auth }) => {
            const wireType = auth.type === 'agent' ? 'publickey' : auth.type;
            return !methodsLeft || methodsLeft.includes(wireType);
        });
        if (index === -1) return false;

        const [method] = remaining.splice(index, 1);
        tried.push(method.label);
        return method.auth;
    };
}

module.exports = { buildAuthMethods, createAuthHandler, expandHome };
