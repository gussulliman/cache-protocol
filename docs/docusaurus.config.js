// @ts-check

/** @type {import('@docusaurus/types').Config} */
const config = {
    title: "cache.",
    tagline: "Stake DIEM. Earn DIEM. Sleep.",
    favicon: "/img/favicon.ico",

    url: "https://docs.cache.puttowork.co",
    baseUrl: "/",

    organizationName: "cache-protocol",
    projectName: "cache",
    trailingSlash: false,

    onBrokenLinks: "throw",
    onBrokenMarkdownLinks: "warn",

    i18n: {
        defaultLocale: "en",
        locales: ["en"],
    },

    presets: [
        [
            "classic",
            /** @type {import('@docusaurus/preset-classic').Options} */
            ({
                docs: {
                    sidebarPath: "./sidebars.js",
                    routeBasePath: "/",
                },
                blog: false,
                theme: {
                    customCss: "./src/css/custom.css",
                },
            }),
        ],
    ],

    themeConfig:
        /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
        ({
            navbar: {
                title: "cache.",
                items: [
                    {type: "docSidebar", sidebarId: "docs", position: "left", label: "Docs"},
                    {href: "https://cache.puttowork.co", label: "App", position: "right"},
                ],
            },
            footer: {
                style: "dark",
                links: [
                    {
                        title: "Protocol",
                        items: [
                            {label: "What is cache?", to: "/"},
                            {label: "How it works", to: "/how-it-works"},
                            {label: "Risk disclosure", to: "/risks"},
                        ],
                    },
                    {
                        title: "Operators",
                        items: [
                            {label: "Launch runbook", to: "/runbook"},
                            {label: "Architecture", to: "/architecture"},
                            {label: "Contributing", to: "/contributing"},
                        ],
                    },
                ],
                copyright: `cache. — Protocol-Owned Inference`,
            },
            colorMode: {
                defaultMode: "dark",
                disableSwitch: false,
                respectPrefersColorScheme: true,
            },
        }),
};

module.exports = config;
