
import { StageLinqInstance } from '../StageLinq';

const stageLinq = new StageLinqInstance({
    downloadDbSources: false,
    enableFileTranfer: false
});

stageLinq.devices.on('connected', (info) => {
    console.log(`Connected: ${info.software?.name ?? 'Unknown device'}`);
});

stageLinq.devices.on('message', (_info, data) => {
    const state = data.message;

    if (!state?.name || !state.json) {
        return;
    }

    const name = state.name;

    // Display relevant mixer and playback states only.
    if (
        !name.startsWith('/Mixer/') &&
        !name.includes('/ExternalMixerVolume') &&
        !name.endsWith('/Play') &&
        !name.endsWith('/PlayState')
    ) {
        return;
    }

    console.log(`${name} => ${JSON.stringify(state.json)}`);
});

process.on('SIGINT', async () => {
    await stageLinq.disconnect();
    process.exit(0);
});

console.log('Connecting to StageLinQ...');

stageLinq.connect()
    .then(() => console.log('Listening for StateMap updates...'))
    .catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
