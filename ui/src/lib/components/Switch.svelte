<script lang="ts">
    let {
        checked,
        label,
        onchange,
    }: { checked: boolean; label: string; onchange: (value: boolean) => void } =
        $props()
</script>

<button
    class="switch"
    class:on={checked}
    role="switch"
    aria-checked={checked}
    aria-label={label}
    type="button"
    onclick={() => onchange(!checked)}
>
    <span class="knob"></span>
</button>

<style>
    .switch {
        position: relative;
        width: 44px;
        height: 26px;
        flex: none;
        border-radius: 13px;
        border: 1px solid var(--ink);
        background: transparent;
        margin: 9px 0;
    }
    .switch::before {
        content: '';
        position: absolute;
        inset: -9px -2px;
    }
    .knob {
        position: absolute;
        top: 3px;
        left: 3px;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background: var(--ink);
        transition: transform 0.15s ease-out;
    }
    .on {
        background: var(--act);
    }
    .on .knob {
        background: var(--act-ink);
        transform: translateX(18px);
    }
</style>
