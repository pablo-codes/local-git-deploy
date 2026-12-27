const SFTP = require('ssh2-sftp-client');
const path = require('path');
const fs = require('fs');
const os = require('os');
const chalk = require('chalk');
const { buildAuthMethods, createAuthHandler } = require('../ssh-auth');

class SFTPClient {
    constructor(config) {
        this.config = config;
        this.client = new SFTP();
        // Per-branch state file naming: feature/login → .deploy-sync-state-feature-login
        this.stateFileName = config._branch
            ? `.deploy-sync-state-${config._branch.replace(/\//g, '-')}`
            : '.deploy-sync-state';
    }

    async connect() {
        const { server, port, user } = this.config;
        const { methods, skipped } = await buildAuthMethods(this.config);
        const tried = [];

        try {
            await this.client.connect({
                host: server,
                port,
                username: user,
                readyTimeout: 20000,
                authHandler: createAuthHandler(user, methods, tried),
            });
        } catch (err) {
            if (!/authentication (methods failed|failures)/i.test(err.message)) throw err;
            throw new Error(
                `Could not authenticate as ${user}@${server}.\n` +
                `  Rejected by the server: ${tried.join(', ') || 'nothing to offer that it accepts'}\n` +
                (skipped.length ? `  Not usable: ${skipped.join(', ')}\n` : '') +
                `  Check that "ssh -p ${port} ${user}@${server}" works. For an encrypted key, load it with ` +
                `ssh-add or set DEPLOY_PASSWORD to its passphrase.`
            );
        }

        // The last method attempted is the one that completed the login
        this.authenticatedWith = tried[tried.length - 1];
    }

    async disconnect() {
        await this.client.end();
    }

    async ensureDir(remotePath) {
        const dir = path.dirname(remotePath).replace(/\\/g, '/');
        const exists = await this.client.exists(dir);
        if (!exists) {
            try {
                await this.client.mkdir(dir, true);
            } catch (err) {
                throw new Error(err.message + await this.remoteDirHint());
            }
        }
    }

    /**
     * An absolute remote_dir starts at the server's root, not at the login
     * directory as it does with many FTP hosts. Point out that mix-up when the
     * same path does exist inside the login directory.
     */
    async remoteDirHint() {
        const remoteDir = this.config.remote_dir;
        if (!remoteDir.startsWith('/')) return '';
        try {
            if (await this.client.exists(remoteDir)) return '';
            const suggestion = path.posix.join(await this.client.cwd(), remoteDir);
            if (!await this.client.exists(suggestion)) return '';
            return `\n  remote_dir "${remoteDir}" does not exist on the server, but "${suggestion}" does. ` +
                `Did you mean "remote_dir: ${suggestion}"?`;
        } catch {
            return '';
        }
    }

    async uploadFile(localPath, remoteRelativePath) {
        const remotePath = path.posix.join(this.config.remote_dir, remoteRelativePath).replace(/\\/g, '/');
        await this.ensureDir(remotePath);
        await this.client.put(localPath, remotePath);
    }

    async deleteFile(remoteRelativePath) {
        const remotePath = path.posix.join(this.config.remote_dir, remoteRelativePath).replace(/\\/g, '/');
        const exists = await this.client.exists(remotePath);
        if (exists) {
            await this.client.delete(remotePath);
        }
    }

    async readStateFile() {
        const remotePath = path.posix.join(this.config.remote_dir, this.stateFileName).replace(/\\/g, '/');
        const exists = await this.client.exists(remotePath);
        if (!exists) return null;

        // Use os.tmpdir() + PID to avoid race conditions on parallel CI runs
        const localTempPath = path.join(os.tmpdir(), `.deploy-sync-state-${process.pid}.tmp`);
        await this.client.fastGet(remotePath, localTempPath);
        const state = fs.readFileSync(localTempPath, 'utf8').trim();
        fs.unlinkSync(localTempPath);
        return state;
    }

    async writeStateFile(hash) {
        const localTempPath = path.join(os.tmpdir(), `.deploy-sync-state-${process.pid}.tmp`);
        fs.writeFileSync(localTempPath, hash);
        try {
            await this.uploadFile(localTempPath, this.stateFileName);
        } finally {
            if (fs.existsSync(localTempPath)) fs.unlinkSync(localTempPath);
        }
    }

    /**
     * Execute a command on the remote server via the underlying SSH connection.
     * Streams stdout/stderr in real-time and rejects on non-zero exit code.
     */
    async executeCommand(command) {
        return new Promise((resolve, reject) => {
            // Access the underlying ssh2.Client from ssh2-sftp-client
            const sshClient = this.client.client;

            sshClient.exec(command, (err, stream) => {
                if (err) return reject(err);

                let stdout = '';
                let stderr = '';

                stream.on('data', (data) => {
                    stdout += data.toString();
                    process.stdout.write(chalk.dim(data.toString()));
                });

                stream.stderr.on('data', (data) => {
                    stderr += data.toString();
                    process.stderr.write(chalk.red(data.toString()));
                });

                stream.on('close', (code) => {
                    if (code !== 0) {
                        reject(new Error(`Command exited with code ${code}: ${stderr.trim()}`));
                    } else {
                        resolve({ stdout, stderr, code });
                    }
                });
            });
        });
    }

    /**
     * Upload a local script file to a temp location on the server,
     * make it executable, run it, then clean up.
     */
    async executeScript(localScriptPath) {
        const remoteTmpPath = `/tmp/.deploy-script-${process.pid}-${Date.now()}.sh`;

        // Upload the script directly (absolute path, not relative to remote_dir)
        await this.client.put(localScriptPath, remoteTmpPath);
        await this.executeCommand(`chmod +x ${remoteTmpPath}`);

        try {
            await this.executeCommand(remoteTmpPath);
        } finally {
            // Clean up remote temp script
            await this.executeCommand(`rm -f ${remoteTmpPath}`);
        }
    }
}

module.exports = SFTPClient;
