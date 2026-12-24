<script setup lang="ts">
import type { TrendDetail } from "./trend-workspace-types";
defineProps<{ detail: Pick<TrendDetail, "data_quality" | "momentum_percent"> }>();
</script>
<template>
  <dl class="trend-detail-secondary" aria-label="补充指标">
    <div>
      <dt>数据状态</dt>
      <dd>
        {{
          detail.data_quality.coverage_status === "covered"
            ? "已覆盖"
            : detail.data_quality.coverage_status === "insufficient_data"
              ? "数据不足"
              : detail.data_quality.coverage_status
        }}
      </dd>
    </div>
    <div>
      <dt>环比</dt>
      <dd>
        {{ detail.momentum_percent == null ? "数据不足" : `${detail.momentum_percent}%` }}
      </dd>
    </div>
  </dl>
</template>
