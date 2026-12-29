import {describe, beforeEach, beforeAll, afterEach, afterAll, test, expect} from 'vitest';
import {type Page, type Browser} from 'puppeteer';
import st from 'st';
import http, {type Server} from 'http';
import {PNG} from 'pngjs';
import pixelmatch from 'pixelmatch';
import type {AddressInfo} from 'net';

import {launchPuppeteer} from '../lib/puppeteer_config';
import type {Map, GeoJSONSource, RasterTileSource} from '../../../dist/maplibre-gl';

const size = 512;
/** Expected console notes. The screenshots themselves cause the one about ReadPixels. */
const harmless = /CONTEXT_LOST_WEBGL|GPU stall due to ReadPixels/;

let server: Server;
let browser: Browser;
let page: Page;
let problems: string[];

declare const map: Map & Record<string, any>;
declare const stripe: {added: number; removed: number};
declare const ready: Promise<void>;
declare let loseContext: WEBGL_lose_context;
declare const releaseStyle: () => void;

async function open(scene: string) {
    const port = (server.address() as AddressInfo).port;
    await page.goto(`http://localhost:${port}/test/integration/browser/fixtures/context_loss.html?scene=${scene}`, {waitUntil: 'domcontentloaded'});
}

/** Waits for a frame in which everything has loaded. A selection repaints forever, so `idle` would never come. */
async function settle() {
    await page.evaluate(async () => {
        await ready;
        do {
            map.triggerRepaint();
            await map.once('render');
        } while (!map.loaded() || !map.areTilesLoaded() || Object.values(map.style.modelManager._models).some((model: any) => model.status === 'loading'));
        for (let i = 0; i < 3; i++) {
            map.triggerRepaint();
            await map.once('render');
        }
    });
}

async function lose() {
    await page.evaluate(async () => {
        window['loseContext'] ??= map.painter.context.gl.getExtension('WEBGL_lose_context');
        const lost = map.once('webglcontextlost');
        loseContext.loseContext();
        await lost;
    });
}

async function restore() {
    await page.evaluate(async () => {
        const restored = map.once('webglcontextrestored');
        // The browser refuses to restore a context until the lost event has been handled.
        setTimeout(() => loseContext.restoreContext(), 0);
        await restored;
    });
}

async function grab(): Promise<PNG> {
    return PNG.sync.read(Buffer.from(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: size, height: size}})));
}

function differingPixels(a: PNG, b: PNG): number {
    return pixelmatch(a.data, b.data, null, size, size, {threshold: 0.1});
}

async function goldPixels(): Promise<number> {
    const {data} = await grab();
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] - data[i + 2] > 120 && data[i + 1] > 120) count++;
    return count;
}

describe('WebGL context loss', () => {
    beforeAll(async () => {
        server = http.createServer(st(process.cwd()));
        await new Promise<void>((resolve) => server.listen(resolve));
        browser = await launchPuppeteer();
    }, 40000);

    beforeEach(async () => {
        page = await browser.newPage();
        problems = [];
        page.on('pageerror', (e: Error) => problems.push(String(e)));
        page.on('console', (message) => {
            if (message.type() === 'error' || message.type() === 'warn') problems.push(message.text());
        });
        await page.setViewport({width: size, height: size, deviceScaleFactor: 1});
    }, 40000);

    afterEach(async () => {
        await page.close();
    }, 40000);

    afterAll(async () => {
        await browser.close();
        if (server) server.close();
    }, 40000);

    for (const scene of ['city', 'globe', 'terrain']) {
        test(`the ${scene} scene looks the same after two losses in a row`, {timeout: 60000}, async () => {
            await open(scene);
            await settle();
            const before = await grab();
            const camera = () => page.evaluate(() => [...map.getCenter().toArray(), map.getZoom(), map.getPitch(), map.getBearing(), map.transform.elevation]);
            const cameraBefore = await camera();
            for (let i = 0; i < 2; i++) {
                await lose();
                // The pointer keeps moving over a map that cannot draw.
                await page.mouse.move(100 + i * 50, 300);
                expect(await page.evaluate(() => map.unproject([200, 400]).lng)).toBeCloseTo(cameraBefore[0], 1);
                await restore();
                // The height over terrain comes back with the elevation tiles.
                expect((await camera()).slice(0, 5)).toEqual(cameraBefore.slice(0, 5));
            }
            await settle();
            expect(await camera()).toEqual(cameraBefore);
            expect(differingPixels(before, await grab())).toBe(0);
            expect(problems.filter(text => !harmless.test(text))).toEqual([]);
        });
    }

    test('keeps the style, its models, the selection, feature state and custom layers', {timeout: 60000}, async () => {
        await open('city');
        await settle();
        const goldBefore = await goldPixels();
        const state = await page.evaluate(async () => {
            map.setModelSelection(7);
            const styleBefore = map.style;
            // The user has moved away from the view the page opened with.
            map.jumpTo({center: [map.getCenter().lng + 0.0004, map.getCenter().lat], zoom: map.getZoom() - 0.3, bearing: 12});
            const camera = () => [...map.getCenter().toArray(), map.getZoom(), map.getBearing(), map.getPitch()];
            const cameraBefore = camera();
            window['loseContext'] = map.painter.context.gl.getExtension('WEBGL_lose_context');
            const lost = map.once('webglcontextlost');
            loseContext.loseContext();
            await lost;
            // An app keeps working on its map while the context is gone.
            map.setFeatureState({source: 'points', id: 3}, {selected: true});
            map.setPaintProperty('bg', 'background-color', '#ffffff');
            const restored = map.once('webglcontextrestored');
            setTimeout(() => loseContext.restoreContext(), 0);
            await restored;
            return {
                sameStyle: map.style === styleBefore,
                cameraMoved: camera().map((value, i) => value - cameraBefore[i]),
                models: map.listModels(),
                selection: map.getModelSelection(),
                pointStates: [2, 3].map((id) => map.getFeatureState({source: 'points', id})),
                background: map.getPaintProperty('bg', 'background-color'),
                custom: [stripe.added, stripe.removed, Boolean(map.getLayer('stripe'))]
            };
        });
        expect(state).toEqual({
            sameStyle: true,
            cameraMoved: [0, 0, 0, 0, 0],
            models: ['house'],
            selection: 7,
            pointStates: [{selected: true}, {selected: true}],
            background: '#ffffff',
            custom: [2, 1, true]
        });
        await settle();
        // The gold halo of the selected model is on screen again. It pulses, so wait for a bright frame.
        await expect.poll(goldPixels, {timeout: 20000}).toBeGreaterThan(goldBefore + 200);
    });

    test('a model that was still loading arrives after the loss', {timeout: 60000}, async () => {
        await open('city');
        await settle();
        const before = await grab();
        let release: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        await page.setRequestInterception(true);
        page.on('request', async (request) => {
            if (request.url().includes('house.glb')) await held;
            await request.continue();
        });
        await page.evaluate(() => { map.addModel('house', '../../assets/models/house.glb?again'); });
        await lose();
        release();
        await restore();
        await settle();
        expect(differingPixels(before, await grab())).toBe(0);
    });

    test('a hidden page draws the map once it is shown again', {timeout: 60000}, async () => {
        await open('city');
        await settle();
        const before = await grab();
        // A hidden page gets no animation frames.
        await page.evaluate(() => {
            window['heldFrames'] = [];
            window['realFrame'] = window.requestAnimationFrame;
            window.requestAnimationFrame = (callback) => window['heldFrames'].push(callback);
        });
        await lose();
        await restore();
        await page.evaluate(() => {
            map.setPaintProperty('dots', 'circle-radius', 7);
            const points = map.getSource<GeoJSONSource>('points');
            points.setData(points.serialize().data);
            window.requestAnimationFrame = window['realFrame'];
            for (const callback of window['heldFrames']) requestAnimationFrame(callback);
        });
        await settle();
        expect(differingPixels(before, await grab())).toBe(0);
    });

    test('tiles that arrive while the context is gone are uploaded to the restored one', {timeout: 60000}, async () => {
        await open('city');
        await settle();
        const before = await grab();
        await lose();
        await page.evaluate(async () => {
            const tiles = map.getSource<RasterTileSource>('tiles');
            const refreshed = new Promise<void>((resolve) => {
                map.on('sourcedata', (e) => { if (e.sourceId === 'tiles' && e.sourceDataType === 'content') resolve(); });
            });
            tiles.setTiles(['checker://second/{z}/{x}/{y}']);
            await refreshed;
            await new Promise((resolve) => setTimeout(resolve, 300));
        });
        await restore();
        await settle();
        expect(differingPixels(before, await grab())).toBe(0);
        expect(problems.filter(text => !harmless.test(text))).toEqual([]);
    });

    for (const loss of [true, false]) {
        test(`a source gets a new address while its tiles are loading${loss ? ' after a loss' : ''}`, {timeout: 60000}, async () => {
            await open('city');
            await settle();
            await page.evaluate(async () => {
                // The first address answers late, the second at once.
                map.setStyle({
                    version: 8,
                    sources: {tiles: {type: 'raster', tiles: ['plain://red/400/{z}/{x}/{y}'], tileSize: 256}},
                    layers: [{id: 'tiles', type: 'raster', source: 'tiles', paint: {'raster-fade-duration': 0}}]
                }, {diff: false});
                await map.once('style.load');
                map.setPitch(0);
            });
            const change = () => { map.getSource<RasterTileSource>('tiles').setTiles(['plain://blue/0/{z}/{x}/{y}']); };
            if (loss) {
                await settle();
                await lose();
                await page.evaluate(`map.once('webglcontextrestored', ${change})`);
                await restore();
            } else {
                await page.evaluate(async () => { await map.once('render'); });
                await page.evaluate(change);
            }
            await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 800)));
            await settle();
            const {data} = await grab();
            expect([...data.subarray(0, 3)]).toEqual([0, 0, 255]);
            expect(problems.filter(text => !harmless.test(text))).toEqual([]);
        });
    }

    test('the pointer and a marker over terrain that was lost before its first frame', {timeout: 60000}, async () => {
        await open('terrain&lose=early');
        await page.evaluate(async () => { await window['lost']; });
        await page.mouse.move(100, 300);
        await page.mouse.move(150, 300);
        const opacity = await page.evaluate(async () => {
            map.panBy([20, 0], {animate: false});
            await new Promise((resolve) => setTimeout(resolve, 300));
            return [map.terrain !== null, window['marker'].getElement().style.opacity];
        });
        expect(opacity).toEqual([true, '1']);
        await restore();
        await settle();
        expect(problems.filter(text => !harmless.test(text))).toEqual([]);
    });

    for (const [name, style] of [['replaced', 'held://style'], ['removed', null]]) {
        test(`a style with terrain that is ${name} while the context is gone`, {timeout: 60000}, async () => {
            await open('terrain');
            await settle();
            await lose();
            await page.evaluate((style) => {
                map.setStyle(style, {diff: false});
                map.getContainer().style.width = '400px';
            }, style);
            await restore();
            const state = await page.evaluate(async (style) => {
                const blue = {version: 8 as const, sources: {}, layers: [{id: 'blue', type: 'background' as const, paint: {'background-color': '#0000ff'}}]};
                const loaded = map.once('style.load');
                if (style) releaseStyle(); else map.setStyle(blue);
                await loaded;
                return {width: map.getCanvas().width, terrain: map.getTerrain()};
            }, style);
            expect(state).toEqual({width: 400, terrain: null});
            await settle();
            const {data} = await grab();
            expect([...data.subarray(0, 3)]).toEqual([0, 0, 255]);
            expect(problems.filter(text => !harmless.test(text))).toEqual([]);
        });
    }
});
