import { StageLinqListener } from '../../network/StageLinqListener';
import { announce, unannounce, createDiscoveryMessage } from '../../network/announce';
import { ActingAsDevice } from '../../types/tokens';
import { Action } from '../../types/common';
import { StageS3DeviceInventory } from './s3-device-selection';
import type { S3DeviceSelection } from './s3-device-selection';

// Short, exclusively owned discovery process. No device TCP connections,
// database operations, dashboard listener or persistent state. The parent
// waits for process exit before starting a selected-session worker.
async function discover(preference: string | null): Promise<S3DeviceSelection> {
    const inventory = new StageS3DeviceInventory();
    const listener = new StageLinqListener();
    let failure: Error | null = null;
    try {
        await new Promise<void>((resolve, reject) => listener.listenForDevices(
            info => inventory.observe(info), { listening: resolve, error: error => { failure = error; reject(error); } }));
        await announce(createDiscoveryMessage(Action.Login, ActingAsDevice.NowPlaying));
        await new Promise<void>(resolve => setTimeout(resolve, 5000));
        if (failure) throw failure;
        inventory.seal();
        return inventory.resolve(preference);
    } finally {
        try { listener.stop(); }
        finally { await unannounce(createDiscoveryMessage(Action.Logout, ActingAsDevice.NowPlaying)); }
    }
}
if (require.main === module) {
    // This disposable process has no persistent work. Explicit exit after
    // flushing the reply also closes any partially initialized UDP sockets.
    const run = async (): Promise<void> => {
        if (process.argv.length > 3) throw Error('Unexpected discovery arguments');
        const result = await discover(process.argv[2] ?? null);
        process.stdout.write(JSON.stringify(result), () => process.exit(0));
    };
    void run().catch(error => process.stderr.write(String(error).slice(0, 2000), () => process.exit(1)));
}
