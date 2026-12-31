/**
 * Input-script detection for detect(): the walk only transliterates
 * systems whose source script matches the input — loading every bundled
 * map per request exceeds the Workers CPU budget (1102s in production).
 * Ranges cover exactly the source scripts present in the corpus.
 */
export const SCRIPT_RANGES = [
    [
        "Latn",
        [
            [0x41, 0x5a],
            [0x61, 0x7a],
            [0xc0, 0xff],
            [0x100, 0x24f],
        ],
    ],
    [
        "Grek",
        [
            [0x370, 0x3ff],
            [0x1f00, 0x1fff],
        ],
    ],
    ["Cyrl", [[0x400, 0x52f]]],
    ["Armn", [[0x530, 0x58f]]],
    ["Hebr", [[0x590, 0x5ff]]],
    [
        "Arab",
        [
            [0x600, 0x6ff],
            [0x750, 0x77f],
            [0xfb50, 0xfdff],
            [0xfe70, 0xfeff],
        ],
    ],
    [
        "Syrc",
        [
            [0x700, 0x74f],
            [0x860, 0x86f],
        ],
    ],
    ["Thaa", [[0x780, 0x7bf]]],
    ["Nkoo", [[0x7c0, 0x7ff]]],
    ["Deva", [[0x900, 0x97f]]],
    ["Beng", [[0x980, 0x9ff]]],
    ["Guru", [[0xa00, 0xa7f]]],
    ["Gujr", [[0xa80, 0xaff]]],
    ["Orya", [[0xb00, 0xb7f]]],
    ["Taml", [[0xb80, 0xbff]]],
    ["Telu", [[0xc00, 0xc7f]]],
    ["Kana", [[0xc80, 0xcff]]],
    ["Mlym", [[0xd00, 0xd7f]]],
    ["Sinh", [[0xd80, 0xdff]]],
    ["Thai", [[0xe00, 0xe7f]]],
    ["Laoo", [[0xe80, 0xeff]]],
    ["Tibt", [[0xf00, 0xfff]]],
    // Khutsuri: Asomtavruli (10A0..) and Nuskhuri (2D00..); Mkhedruli
    // below is "Geor".
    [
        "Geok",
        [
            [0x10a0, 0x10cf],
            [0x2d00, 0x2d2f],
        ],
    ],
    [
        "Geor",
        [
            [0x10d0, 0x10ff],
            [0x1c90, 0x1cbf],
        ],
    ],
    [
        "Mymr",
        [
            [0x1000, 0x109f],
            [0xa9e0, 0xa9ff],
            [0xaa60, 0xaa7f],
        ],
    ],
    ["Ethi", [[0x1200, 0x137f]]],
    [
        "Cher",
        [
            [0x13a0, 0x13ff],
            [0xab70, 0xabbf],
        ],
    ],
    [
        "Cans",
        [
            [0x1400, 0x167f],
            [0x18b0, 0x18ff],
        ],
    ],
    [
        "Khmr",
        [
            [0x1780, 0x17ff],
            [0x19e0, 0x19ff],
        ],
    ],
    ["Mong", [[0x1800, 0x18af]]],
    ["Limb", [[0x1900, 0x194f]]],
    ["Khmr", [[0x19e0, 0x19ff]]],
    ["Bali", [[0x1b00, 0x1b7f]]],
    ["Batk", [[0x1bc0, 0x1bff]]],
    ["Lepc", [[0x1c00, 0x1c4f]]],
    ["Olck", [[0x1c50, 0x1c7f]]],
    ["Copt", [[0x2c80, 0x2cff]]],
    ["Tfng", [[0x2d30, 0x2d7f]]],
    [
        "Hang",
        [
            [0x1100, 0x11ff],
            [0x3130, 0x318f],
            [0xac00, 0xd7af],
        ],
    ],
    [
        "Hrkt",
        [
            [0x3040, 0x309f],
            [0x30a0, 0x30ff],
            [0x31f0, 0x31ff],
        ],
    ],
    [
        "Hani",
        [
            [0x2e80, 0x2eff],
            [0x3400, 0x4dbf],
            [0x4e00, 0x9fff],
            [0xf900, 0xfaff],
            [0x20000, 0x2a6df],
        ],
    ],
    ["Dsrt", [[0x10400, 0x1044f]]],
    ["Adlm", [[0x1e900, 0x1e95f]]],
    ["Brah", [[0x11000, 0x1107f]]],
    ["Kthi", [[0x11080, 0x110cf]]],
    ["Shrd", [[0x11180, 0x111df]]],
    ["Gran", [[0x11300, 0x1137f]]],
    ["Newa", [[0x11400, 0x1147f]]],
    ["Modi", [[0x11600, 0x1165f]]],
    ["Takr", [[0x11680, 0x116cf]]],
    ["Vaii", [[0xa500, 0xa63f]]],
    ["Java", [[0xa980, 0xa9df]]],
    ["Cham", [[0xaa00, 0xaa5f]]],
    [
        "Mtei",
        [
            [0xaae0, 0xaaff],
            [0xabc0, 0xabff],
        ],
    ],
];
function scriptOfCodePoint(cp) {
    for (const [script, ranges] of SCRIPT_RANGES) {
        for (const [lo, hi] of ranges) {
            if (cp >= lo && cp <= hi)
                return script;
        }
    }
    return null;
}
export function detectInputScript(input) {
    const counts = new Map();
    for (const ch of input) {
        const script = scriptOfCodePoint(ch.codePointAt(0));
        if (script)
            counts.set(script, (counts.get(script) ?? 0) + 1);
    }
    let best = null;
    let bestWeighted = 0;
    for (const [script, n] of counts) {
        // A Latin majority is the weakest signal: one stray non-Latin letter
        // outranks any amount of Latin.
        const weighted = script === "Latn" ? n - 0.5 : n;
        if (weighted > bestWeighted) {
            best = script;
            bestWeighted = weighted;
        }
    }
    return best;
}
// Detected script → corpus source_script values that can legitimately
// process it. ("Kana" is Kannada in this corpus; "Kore" is the mixed
// Hangul+Latin jamo family; "Hrkt" is Japanese kana; the Shan map reads
// the Myanmar block, so "Mymr" covers both Mymr and Shan maps.)
export const FAMILIES = {
    Latn: ["Latn"],
    Grek: ["Grek"],
    Cyrl: ["Cyrl"],
    Armn: ["Armn"],
    Hebr: ["Hebr"],
    Arab: ["Arab"],
    Syrc: ["Syrc"],
    Thaa: ["Thaa"],
    Nkoo: ["Nkoo"],
    Deva: ["Deva"],
    Beng: ["Beng"],
    Guru: ["Guru"],
    Gujr: ["Gujr"],
    Orya: ["Orya"],
    Taml: ["Taml"],
    Telu: ["Telu"],
    Kana: ["Kana"],
    Mlym: ["Mlym"],
    Sinh: ["Sinh"],
    Thai: ["Thai"],
    Laoo: ["Laoo"],
    Tibt: ["Tibt"],
    Geok: ["Geok"],
    Geor: ["Geor"],
    Mymr: ["Mymr", "Shan"],
    Ethi: ["Ethi"],
    Cher: ["Cher"],
    Cans: ["Cans"],
    Khmr: ["Khmr"],
    Mong: ["Mong"],
    Limb: ["Limb"],
    Bali: ["Bali"],
    Batk: ["Batk"],
    Lepc: ["Lepc"],
    Olck: ["Olck"],
    Copt: ["Copt"],
    Tfng: ["Tfng"],
    Dsrt: ["Dsrt"],
    Adlm: ["Adlm"],
    Brah: ["Brah"],
    Kthi: ["Kthi"],
    Shrd: ["Shrd"],
    Gran: ["Gran"],
    Newa: ["Newa"],
    Modi: ["Modi"],
    Takr: ["Takr"],
    Vaii: ["Vaii"],
    Java: ["Java"],
    Cham: ["Cham"],
    Mtei: ["Mtei"],
    Hang: ["Hang", "Kore"],
    Hrkt: ["Hrkt", "Kore"],
    Hani: ["Hani", "Hans", "Kore", "Hrkt"],
};
export function sourceMatchesScript(sourceScript, detected) {
    const family = FAMILIES[detected];
    return !!sourceScript && !!family && family.includes(sourceScript);
}
