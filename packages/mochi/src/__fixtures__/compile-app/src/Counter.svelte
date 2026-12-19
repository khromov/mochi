<script lang="ts">
  let { start }: { start: number } = $props();
  let count = $state(start);
</script>

<button id="counter" onclick={() => count++}>count {count}</button>

<style>
  button {
    font-weight: bold;
  }
</style>
