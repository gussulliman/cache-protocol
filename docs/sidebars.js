/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
    docs: [
        {
            type: "category",
            label: "Introduction",
            items: ["index", "how-it-works", "faq", "risks"],
        },
        {
            type: "category",
            label: "Technical",
            items: ["architecture", "contracts", "redemption-lifecycle"],
        },
        {
            type: "category",
            label: "Operators",
            items: ["runbook", "contributing"],
        },
    ],
};

module.exports = sidebars;
