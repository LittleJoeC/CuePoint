import * as assert from 'node:assert/strict';
import { parseS3LegacyCompatibility } from './s3-legacy-compatibility';

// Fictional identity used only by explicit synthetic self-tests. Never a default.
export function fixtureLegacyContext() {
    const context = parseS3LegacyCompatibility(JSON.stringify({version:1,
        deviceToken:'12345678-1234-4567-89ab-123456789abc', sourceName:'Fixture Library (SD)'}));
    assert.ok(context.status === 'configured');
    return context;
}
