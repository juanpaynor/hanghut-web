"use client";

import Matter from "matter-js";
import { useEffect, useRef } from "react";

/* ─────────────────────────────────────────────────────────────────────────
   Falling tickets + confetti. Replaces the old "John wants to get coffee"
   cards (physics-cards.tsx), which were made-up hangout requests and only ran
   on desktop.

   Built to be reused by every landing section ("falling objects on each
   section"), so it sizes itself to its PARENT, not the window, and takes its
   labels as a prop.

   Devices:
   - Desktop (fine pointer, ≥1024px): grab and throw tickets with the mouse.
   - Phones/tablets: no dragging. Matter's touch handler calls preventDefault,
     which would freeze page scrolling on the hero, so the canvas stays
     pointer-events:none and we only listen for taps on the parent.
     Fewer, smaller pieces so a mid-range Android keeps 60fps.
   - Everyone: tap/click an empty spot → nearby tickets get blasted away and a
     puff of confetti pops out. Any element can trigger the same pop by
     dispatching `hh:burst` on window with { x, y } in client coordinates
     (the hero buttons do this on press).
   - Reduced motion: renders nothing.

   Pauses completely while scrolled out of view.
   ───────────────────────────────────────────────────────────────────────── */

export type BurstDetail = { x: number; y: number };

export function burstAt(x: number, y: number) {
    window.dispatchEvent(new CustomEvent<BurstDetail>("hh:burst", { detail: { x, y } }));
}

// English only (user's call). Half real event types, half jokes.
const DEFAULT_LABELS = [
    "COMEDY", "RAVE", "GIG", "OPEN MIC", "FESTIVAL",
    "PLUS ONE", "FRONT ROW", "NO FOMO", "LATE AGAIN", "VIP (KINDA)",
    "MAIN CHARACTER", "ONE MORE SONG", "SQUAD GOALS", "DANCE FLOOR",
];

// Faces get dizzy (😵) when something hits them hard. Stick to emoji from
// 2015-ish or older: newer ones render as empty boxes on older Androids.
const FACES = ["😂", "🥳", "😎", "🤩", "😍", "😜"];
const PARTY = ["🎉", "🎤", "🍻", "🎸", "💃", "🕺", "🔥", "🥭", "🍕", "🎧", "🎟️"];
const DIZZY = "😵";
const PIN_COLORS = ["#4f46e5", "#ff5fa2", "#ffb547", "#17152f"];

// [ticket fill, main text, small text]
const PALETTES: [string, string, string][] = [
    ["#4f46e5", "#ffffff", "#c7c2ff"],
    ["#ffffff", "#17152f", "#6d5efc"],
    ["#ffb547", "#1a1300", "#6b4500"],
    ["#ff5fa2", "#1d0a14", "#5c1033"],
    ["#17152f", "#ffffff", "#ffb547"],
];
const CONFETTI = ["#4f46e5", "#6d5efc", "#ffb547", "#ff5fa2", "#22c55e", "#17152f"];

const TW = 220;
const TH = 92;
const STUB = 0.74; // where the perforation sits, as a fraction of width

function rounded(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

function drawTicket(label: string, [fill, ink, small]: [string, string, string], no: number) {
    const s = 2;
    const PAD = 18;
    const c = document.createElement("canvas");
    c.width = (TW + PAD * 2) * s;
    c.height = (TH + PAD * 2) * s;
    const ctx = c.getContext("2d");
    if (!ctx) return "";
    ctx.scale(s, s);
    ctx.translate(PAD, PAD);

    // body
    ctx.save();
    ctx.shadowColor = "rgba(23,21,48,0.28)";
    ctx.shadowBlur = 16;
    ctx.shadowOffsetY = 6;
    rounded(ctx, 0, 0, TW, TH, 12);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.restore();
    if (fill === "#ffffff") {
        rounded(ctx, 0.5, 0.5, TW - 1, TH - 1, 12);
        ctx.strokeStyle = "rgba(79,70,229,0.3)";
        ctx.stroke();
    }

    // notches punched out at the perforation
    const sx = TW * STUB;
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    for (const y of [0, TH]) {
        ctx.beginPath();
        ctx.arc(sx, y, 9, 0, Math.PI * 2);
        ctx.fill();
    }
    ctx.restore();

    // perforation
    ctx.save();
    ctx.setLineDash([4, 5]);
    ctx.strokeStyle = small;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sx, 14);
    ctx.lineTo(sx, TH - 14);
    ctx.stroke();
    ctx.restore();

    // text
    ctx.fillStyle = small;
    ctx.font = "500 10px 'JetBrains Mono', ui-monospace, monospace";
    ctx.textBaseline = "alphabetic";
    ctx.fillText("ADMIT ONE", 16, 28);

    ctx.fillStyle = ink;
    let size = 28;
    ctx.font = `800 ${size}px 'Bricolage Grotesque', system-ui, sans-serif`;
    while (ctx.measureText(label).width > sx - 30 && size > 14) {
        size -= 1;
        ctx.font = `800 ${size}px 'Bricolage Grotesque', system-ui, sans-serif`;
    }
    ctx.fillText(label, 16, 66);

    // stub: vertical serial number
    ctx.save();
    ctx.translate(sx + (TW - sx) / 2 + 4, TH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = small;
    ctx.font = "500 10px 'JetBrains Mono', ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.fillText(`No. ${String(no).padStart(4, "0")}`, 0, 0);
    ctx.restore();

    return c.toDataURL();
}

const EMOJI_FONT = "'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif";

function drawEmoji(e: string, size: number) {
    const s = 2;
    const c = document.createElement("canvas");
    c.width = c.height = size * s;
    const ctx = c.getContext("2d");
    if (!ctx) return "";
    ctx.scale(s, s);
    ctx.font = `${Math.round(size * 0.82)}px ${EMOJI_FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(e, size / 2, size / 2 + size * 0.06);
    return c.toDataURL();
}

// A map pin: round head with a white hole, tapering to a point. The head's
// centre sits at HEAD_Y of the canvas height so the sprite can be offset onto
// a circular collider that only covers the head.
const PIN_W = 60;
const PIN_H = 84;
const PIN_R = 26;
const PIN_HEAD_Y = 0.36;

function drawPin(color: string) {
    const s = 2;
    const c = document.createElement("canvas");
    c.width = PIN_W * s;
    c.height = PIN_H * s;
    const ctx = c.getContext("2d");
    if (!ctx) return "";
    ctx.scale(s, s);
    const cx = PIN_W / 2;
    const cy = PIN_H * PIN_HEAD_Y;
    ctx.save();
    ctx.shadowColor = "rgba(23,21,48,0.3)";
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, PIN_R, Math.PI * 0.82, Math.PI * 0.18);
    ctx.lineTo(cx, PIN_H - 6);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(cx, cy, PIN_R * 0.38, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    return c.toDataURL();
}

export default function FallingObjects({
    labels = DEFAULT_LABELS,
    className = "absolute inset-0 z-[3]",
}: {
    labels?: string[];
    className?: string;
}) {
    const hostRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const host = hostRef.current;
        const area = host?.parentElement;
        if (!host || !area) return;
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

        let cancelled = false;
        let cleanup = () => {};

        // Draw tickets only once the display fonts are in, or the canvas bakes
        // in the fallback face for good.
        Promise.race([
            Promise.all([
                document.fonts.load("800 28px 'Bricolage Grotesque'"),
                document.fonts.load("500 10px 'JetBrains Mono'"),
            ]),
            new Promise((r) => setTimeout(r, 1500)),
        ]).finally(() => {
            if (!cancelled) cleanup = start(host, area, labels);
        });

        return () => {
            cancelled = true;
            cleanup();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return <div ref={hostRef} aria-hidden className={`pointer-events-none ${className}`} />;
}

function start(host: HTMLDivElement, area: HTMLElement, labels: string[]) {
    const { Engine, Render, Runner, Composite, Bodies, Body, Mouse, MouseConstraint, Query, Common } = Matter;

    const desktop = window.matchMedia("(hover: hover) and (pointer: fine)").matches && window.innerWidth >= 1024;
    const SCALE = desktop ? 0.9 : 0.62;
    const TICKETS = desktop ? 9 : 4;
    const EMOJIS = desktop ? 12 : 6;
    const PINS = desktop ? 5 : 3;
    const CONFETTI_IDLE = desktop ? 8 : 4;
    const CONFETTI_CAP = desktop ? 60 : 30;

    const engine = Engine.create({ enableSleeping: true });
    const world = engine.world;
    engine.gravity.y = 0.8;

    let { width, height } = area.getBoundingClientRect();

    const render = Render.create({
        element: host,
        engine,
        options: {
            width,
            height,
            background: "transparent",
            wireframes: false,
            pixelRatio: Math.min(window.devicePixelRatio, 2),
        },
    });
    render.canvas.style.display = "block";

    const WALL = 200;
    const floor = Bodies.rectangle(width / 2, height + WALL / 2, width * 3, WALL, { isStatic: true, render: { visible: false } });
    const left = Bodies.rectangle(-WALL / 2, 0, WALL, height * 10, { isStatic: true, render: { visible: false } });
    const right = Bodies.rectangle(width + WALL / 2, 0, WALL, height * 10, { isStatic: true, render: { visible: false } });
    Composite.add(world, [floor, left, right]);

    const textures = new Map<string, string>();
    const textureFor = (label: string, pi: number) => {
        const key = `${label}|${pi}`;
        if (!textures.has(key)) textures.set(key, drawTicket(label, PALETTES[pi], Math.floor(Math.random() * 9999)));
        return textures.get(key)!;
    };

    let ticketCount = 0;
    let emojiCount = 0;
    let pinCount = 0;
    const confetti: Matter.Body[] = [];

    const EMOJI_PX = desktop ? 64 : 48;
    const emojiTex = new Map<string, string>();
    const emojiTexture = (e: string) => {
        if (!emojiTex.has(e)) emojiTex.set(e, drawEmoji(e, EMOJI_PX));
        return emojiTex.get(e)!;
    };
    const pinTex = PIN_COLORS.map(drawPin);
    const PIN_SCALE = desktop ? 1 : 0.75;

    // Which bodies are faces (so they can get dizzy), and their normal texture.
    const faceOf = new Map<Matter.Body, string>();
    const dizzyUntil = new Map<Matter.Body, number>();
    const makeDizzy = (b: Matter.Body) => {
        const normal = faceOf.get(b);
        if (!normal || !b.render.sprite) return;
        b.render.sprite.texture = emojiTexture(DIZZY);
        dizzyUntil.set(b, performance.now() + 1300);
    };

    const addEmoji = (x = 30 + Math.random() * Math.max(1, width - 60), y = -80 - Math.random() * 400, vx = 0, vy = 0) => {
        const isFace = Math.random() < 0.45;
        const e = (Common.choose(isFace ? FACES : PARTY) as string);
        const r = EMOJI_PX * 0.36;
        const body = Bodies.circle(x, y, r, {
            restitution: 0.55,
            friction: 0.3,
            frictionAir: 0.01,
            label: "emoji",
            render: { sprite: { texture: emojiTexture(e), xScale: 0.5, yScale: 0.5 } },
        });
        Body.setVelocity(body, { x: vx, y: vy });
        Body.setAngularVelocity(body, (Math.random() - 0.5) * 0.12);
        if (isFace) faceOf.set(body, e);
        Composite.add(world, body);
        emojiCount++;
        return body;
    };

    const addPin = (x = 30 + Math.random() * Math.max(1, width - 60), y = -100 - Math.random() * 400) => {
        const body = Bodies.circle(x, y, PIN_R * PIN_SCALE, {
            restitution: 0.4,
            friction: 0.35,
            frictionAir: 0.012,
            angle: (Math.random() - 0.5) * 0.6,
            label: "pin",
            render: {
                sprite: {
                    texture: pinTex[Math.floor(Math.random() * pinTex.length)],
                    xScale: PIN_SCALE / 2,
                    yScale: PIN_SCALE / 2,
                    // Matter adds this to its own 0.5 centring, so the head's
                    // centre lands on the collider. Missing from Matter's types.
                    yOffset: PIN_HEAD_Y - 0.5,
                } as Matter.IBodyRenderOptionsSprite,
            },
        });
        Composite.add(world, body);
        pinCount++;
    };

    const addTicket = (x = 40 + Math.random() * Math.max(1, width - 80), y = -120 - Math.random() * 300) => {
        const label = Common.choose(labels) as string;
        const pi = Math.floor(Math.random() * PALETTES.length);
        const body = Bodies.rectangle(x, y, TW * SCALE, TH * SCALE, {
            chamfer: { radius: 12 * SCALE },
            restitution: 0.25,
            friction: 0.4,
            frictionAir: 0.012,
            angle: (Math.random() - 0.5) * 0.8,
            label: "ticket",
            render: { sprite: { texture: textureFor(label, pi), xScale: SCALE / 2, yScale: SCALE / 2 } },
        });
        Body.setAngularVelocity(body, (Math.random() - 0.5) * 0.06);
        Composite.add(world, body);
        ticketCount++;
    };

    const addConfetti = (x: number, y: number, vx = 0, vy = 0) => {
        const size = (desktop ? 9 : 7) * (0.7 + Math.random() * 0.6);
        const fillStyle = Common.choose(CONFETTI) as string;
        const body =
            Math.random() < 0.5
                ? Bodies.circle(x, y, size / 2 + 1, { restitution: 0.5, frictionAir: 0.02, render: { fillStyle } })
                : Bodies.rectangle(x, y, size * 1.6, size * 0.7, { restitution: 0.4, frictionAir: 0.025, angle: Math.random() * Math.PI, render: { fillStyle } });
        Body.setVelocity(body, { x: vx, y: vy });
        Body.setAngularVelocity(body, (Math.random() - 0.5) * 0.4);
        Composite.add(world, body);
        confetti.push(body);
        while (confetti.length > CONFETTI_CAP) Composite.remove(world, confetti.shift()!);
    };

    // Opening drop: tickets stagger in, a sprinkle of confetti with them.
    for (let i = 0; i < TICKETS; i++) addTicket(undefined, -120 - i * 140);
    for (let i = 0; i < EMOJIS; i++) addEmoji(undefined, -60 - i * 90);
    for (let i = 0; i < PINS; i++) addPin(undefined, -200 - i * 220);
    for (let i = 0; i < CONFETTI_IDLE; i++) addConfetti(Math.random() * width, -60 - Math.random() * 600);

    // Emoji popped out by taps, on top of the resting set. Oldest go first.
    const extraEmoji: Matter.Body[] = [];
    const EXTRA_EMOJI_CAP = desktop ? 10 : 5;

    const removeBody = (b: Matter.Body) => {
        Composite.remove(world, b);
        if (b.label === "ticket") ticketCount--;
        if (b.label === "emoji") emojiCount--;
        if (b.label === "pin") pinCount--;
        faceOf.delete(b);
        dizzyUntil.delete(b);
        const i = confetti.indexOf(b);
        if (i >= 0) confetti.splice(i, 1);
        const j = extraEmoji.indexOf(b);
        if (j >= 0) extraEmoji.splice(j, 1);
    };

    // A face hit hard by anything goes dizzy for a moment.
    Matter.Events.on(engine, "collisionStart", (ev) => {
        for (const { bodyA, bodyB } of ev.pairs) {
            const dvx = bodyA.velocity.x - bodyB.velocity.x;
            const dvy = bodyA.velocity.y - bodyB.velocity.y;
            if (dvx * dvx + dvy * dvy < 49) continue; // relative speed < 7
            if (faceOf.has(bodyA)) makeDizzy(bodyA);
            if (faceOf.has(bodyB)) makeDizzy(bodyB);
        }
    });

    // ── The pop ──────────────────────────────────────────────────────────
    const burst = (x: number, y: number, power = 1) => {
        for (const b of Composite.allBodies(world)) {
            if (b.isStatic) continue;
            const dx = b.position.x - x;
            const dy = b.position.y - y;
            const dist = Math.hypot(dx, dy);
            const reach = desktop ? 360 : 240;
            if (dist > reach) continue;
            const f = (1 - dist / reach) * (desktop ? 0.09 : 0.06) * power * b.mass;
            Matter.Sleeping.set(b, false);
            Body.applyForce(b, b.position, { x: (dx / (dist || 1)) * f, y: (dy / (dist || 1)) * f - f * 0.6 });
            if (dist < reach * 0.7) makeDizzy(b);
        }
        const n = desktop ? 16 : 10;
        for (let i = 0; i < n; i++) {
            const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.2;
            const v = 6 + Math.random() * 8;
            addConfetti(x, y, Math.cos(a) * v, Math.sin(a) * v);
        }
        // ...and an emoji or two pops out of the tap itself.
        for (let i = 0; i < (Math.random() < 0.5 ? 1 : 2); i++) {
            const a = -Math.PI / 2 + (Math.random() - 0.5) * 1.2;
            const v = 9 + Math.random() * 5;
            extraEmoji.push(addEmoji(x, y, Math.cos(a) * v, Math.sin(a) * v));
        }
        while (extraEmoji.length > EXTRA_EMOJI_CAP) removeBody(extraEmoji.shift()!);
    };

    const toLocal = (clientX: number, clientY: number) => {
        const r = area.getBoundingClientRect();
        return { x: clientX - r.left, y: clientY - r.top, inside: clientY >= r.top && clientY <= r.bottom };
    };

    // Taps on empty hero space. Buttons/links are skipped: they fire their own
    // burst through `hh:burst` so it starts from the button itself.
    const onAreaDown = (e: PointerEvent) => {
        if ((e.target as Element | null)?.closest("a,button,input,label")) return;
        const p = toLocal(e.clientX, e.clientY);
        const hit = Query.point(Composite.allBodies(world).filter((b) => !b.isStatic), p);
        if (desktop && hit.length) return; // grabbing a ticket, not popping
        burst(p.x, p.y);
    };
    area.addEventListener("pointerdown", onAreaDown, { passive: true });

    const onBurst = (e: Event) => {
        const { x, y } = (e as CustomEvent<BurstDetail>).detail;
        const p = toLocal(x, y);
        if (p.inside) burst(p.x, p.y, 0.8);
    };
    window.addEventListener("hh:burst", onBurst);

    // ── Desktop drag ─────────────────────────────────────────────────────
    if (desktop) {
        render.canvas.style.pointerEvents = "auto";
        const mouse = Mouse.create(render.canvas);
        const mc = MouseConstraint.create(engine, { mouse, constraint: { stiffness: 0.2, render: { visible: false } } });
        Composite.add(world, mc);
        // Give the scroll wheel back to the page.
        const m = mouse as unknown as { mousewheel: EventListener };
        mouse.element.removeEventListener("mousewheel", m.mousewheel);
        mouse.element.removeEventListener("DOMMouseScroll", m.mousewheel);
        mouse.element.removeEventListener("wheel", m.mousewheel);
        Matter.Events.on(mc, "mousemove", () => {
            render.canvas.style.cursor = Query.point(Composite.allBodies(world).filter((b) => !b.isStatic), mouse.position).length
                ? "grab"
                : "default";
        });
    }

    Render.run(render);
    const runner = Runner.create();
    Runner.run(runner, engine);

    // ── Pause off-screen ─────────────────────────────────────────────────
    let running = true;
    let visible = true;
    const io = new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting;
        if (visible && !running) {
            Runner.run(runner, engine);
            Render.run(render);
            running = true;
        } else if (!visible && running) {
            Runner.stop(runner);
            Render.stop(render);
            running = false;
        }
    });
    io.observe(area);

    // Recycle anything thrown off-screen; keep every kind topped up.
    const interval = setInterval(() => {
        if (!visible) return;
        for (const b of Composite.allBodies(world)) {
            if (b.isStatic) continue;
            if (b.position.y > height + 400 || b.position.x < -400 || b.position.x > width + 400 || b.position.y < -2000) {
                removeBody(b);
            }
        }
        if (ticketCount < TICKETS) addTicket();
        if (emojiCount - extraEmoji.length < EMOJIS) addEmoji();
        if (pinCount < PINS) addPin();
    }, 400);

    // Dizzy faces recover.
    const dizzyTimer = setInterval(() => {
        const now = performance.now();
        for (const [b, until] of dizzyUntil) {
            if (now < until) continue;
            const normal = faceOf.get(b);
            if (normal && b.render.sprite) b.render.sprite.texture = emojiTexture(normal);
            dizzyUntil.delete(b);
        }
    }, 150);

    const onResize = () => {
        ({ width, height } = area.getBoundingClientRect());
        Render.setSize(render, width, height);
        Body.setPosition(floor, { x: width / 2, y: height + WALL / 2 });
        Body.setPosition(right, { x: width + WALL / 2, y: 0 });
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(area);

    return () => {
        ro.disconnect();
        io.disconnect();
        clearInterval(interval);
        clearInterval(dizzyTimer);
        area.removeEventListener("pointerdown", onAreaDown);
        window.removeEventListener("hh:burst", onBurst);
        Render.stop(render);
        Runner.stop(runner);
        render.canvas.remove();
        Composite.clear(world, false);
        Engine.clear(engine);
    };
}
