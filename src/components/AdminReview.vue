<template>
  <div class="admin-review-container">
    <!-- 页面标题 -->
    <div class="section-header">
      <span class="section-eyebrow">管理员</span>
      <h1 class="section-title">反馈审核</h1>
      <p class="section-description">审核用户提交的数据反馈，审核通过后将自动更新数据</p>
    </div>

    <!-- 统计信息 -->
    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-number">{{ pendingCount }}</div>
        <div class="stat-label">待审核</div>
      </div>
      <div class="stat-card">
        <div class="stat-number">{{ approvedCount }}</div>
        <div class="stat-label">已通过</div>
      </div>
      <div class="stat-card">
        <div class="stat-number">{{ rejectedCount }}</div>
        <div class="stat-label">已拒绝</div>
      </div>
    </div>

    <!-- 筛选选项 -->
    <div class="filter-section">
      <button 
        class="filter-btn" 
        :class="{ active: currentFilter === 'all' }" 
        @click="setFilter('all')"
      >
        全部
      </button>
      <button 
        class="filter-btn" 
        :class="{ active: currentFilter === 'pending' }" 
        @click="setFilter('pending')"
      >
        待审核
      </button>
      <button 
        class="filter-btn" 
        :class="{ active: currentFilter === 'approved' }" 
        @click="setFilter('approved')"
      >
        已通过
      </button>
      <button 
        class="filter-btn" 
        :class="{ active: currentFilter === 'rejected' }" 
        @click="setFilter('rejected')"
      >
        已拒绝
      </button>
      <div class="sort-group">
        <span class="sort-label">排序</span>
        <select class="sort-select" v-model="sortMode">
          <option value="newest">最新提交在前</option>
          <option value="oldest">最早提交在前</option>
          <option value="reviewed">最近审核在前</option>
        </select>
      </div>
    </div>

    <!-- 维护条：已拒绝的工单留着只会拖慢列表，超过保留期自动清掉 -->
    <div class="maintenance-bar">
      <span class="maintenance-text">已拒绝且超过 {{ retentionDays }} 天的反馈，会在提交新反馈或打开本页时自动清理。</span>
      <button class="maintenance-btn" :disabled="purging" @click="purgeOldFeedbacks">
        {{ purging ? '清理中…' : '立即清理' }}
      </button>
    </div>

    <!-- 反馈列表 -->
    <div class="feedback-list">
      <!-- 调试信息 -->
      <div style="background: #f0f0f0; padding: 10px; margin-bottom: 16px; border-radius: 8px;">
        <p>调试: 共 {{ feedbacks.length }} 条反馈，筛选后 {{ filteredFeedbacks.length }} 条</p>
        <p>当前筛选: {{ currentFilter }}</p>
      </div>
      
      <div v-if="filteredFeedbacks.length === 0" class="empty-state">
        <div class="empty-icon">📭</div>
        <p>暂无反馈数据</p>
      </div>

      <div 
        v-for="(feedback, index) in filteredFeedbacks" 
        :key="feedback.id || index"
        class="feedback-card"
        :class="'status-' + feedback.status"
      >
        <!-- 卡片头部 -->
        <div class="feedback-header">
          <div class="feedback-meta">
            <span class="feedback-id">#{{ index + 1 }}</span>
            <span class="feedback-box">盒号: {{ feedback.boxId }}</span>
            <span class="feedback-type">{{ feedback.type }}</span>
            <span class="feedback-time" :title="fullTime(feedback.createTime)">{{
              relTime(feedback.createTime)
            }}</span>
          </div>
          <span class="feedback-status" :class="feedback.status">
            {{ getStatusText(feedback.status) }}
          </span>
        </div>

        <!-- 反馈内容 -->
        <div class="feedback-body">
          <!-- 错误字段 -->
          <div v-if="feedback.errorFields && feedback.errorFields.length > 0" class="info-row">
            <label>错误字段:</label>
            <div class="tag-list">
              <span v-for="field in feedback.errorFields" :key="field" class="tag">
                {{ getFieldName(field) }}
              </span>
            </div>
          </div>

          <!-- 原始数据 -->
          <div class="info-row">
            <label>盒号:</label>
            <div class="data-box error">{{ feedback.boxId }}</div>
          </div>

          <!-- 正确数据 -->
          <div class="info-row" v-if="feedback.modifyData && Object.keys(feedback.modifyData).length">
            <label>修改内容:</label>
            <div class="data-box success">
              <div v-for="(value, key) in feedback.modifyData" :key="key">
                {{ key }}: {{ value }}
              </div>
            </div>
          </div>

          <!-- 详细说明 -->
          <div v-if="feedback.description" class="info-row">
            <label>详细说明:</label>
            <p class="description">{{ feedback.description }}</p>
          </div>

          <!-- 图片 -->
          <div v-if="feedback.images && feedback.images.length > 0" class="info-row">
            <label>图片凭证:</label>
            <div class="image-list">
              <img 
                v-for="(img, imgIndex) in feedback.images" 
                :key="imgIndex"
                :src="img"
                @click="previewImage(img)"
                class="feedback-image"
              />
            </div>
          </div>

          <!-- 用户名 / 公开署名意愿 -->
          <div v-if="feedback.userName" class="info-row">
            <label>用户名:</label>
            <span class="contact">{{ feedback.userName }}</span>
            <span class="credit-flag" :class="feedback.allowCredit ? 'on' : 'off'">
              {{ feedback.allowCredit ? '同意公开署名（满 3 次上玩家贡献）' : '不公开署名' }}
            </span>
          </div>

          <!-- 联系方式 -->
          <div v-if="feedback.contact" class="info-row">
            <label>联系方式:</label>
            <span class="contact">{{ feedback.contact }}</span>
          </div>

          <!-- 提交来源：只有掩码和地区，够封禁、不暴露具体地址 -->
          <div class="info-row" v-if="feedback.client && feedback.client.ipHash">
            <label>来源:</label>
            <span class="contact">
              {{ feedback.client.region || '地区未知' }} · {{ feedback.client.ipMasked || '地址未知' }}
            </span>
            <button
              v-if="!sourceBlocked(feedback)"
              class="btn btn-mini btn-danger"
              @click="blockSource(feedback)"
            >封禁来源</button>
            <button
              v-else
              class="btn btn-mini btn-secondary"
              @click="unblockSource(feedback)"
            >已封禁 · 解封</button>
          </div>

          <!-- 提交时间 -->
          <div class="info-row">
            <label>提交时间:</label>
            <span class="time">{{ formatTime(feedback.createTime) }}</span>
          </div>
        </div>

        <!-- 操作按钮 -->
        <div class="feedback-actions" v-if="feedback.status === 'pending'">
          <button class="btn btn-success" @click="approveFeedback(feedback, index)">
            ✓ 通过
          </button>
          <button class="btn btn-danger" @click="showRejectDialog(feedback, index)">
            ✗ 拒绝
          </button>
        </div>

        <!-- 审核信息 -->
        <div v-if="feedback.status !== 'pending' && feedback.reviewInfo" class="review-info">
          <p>
            <strong>审核人:</strong> {{ feedback.reviewInfo.reviewer }}
          </p>
          <p>
            <strong>审核时间:</strong> {{ formatTime(feedback.reviewInfo.reviewTime) }}
          </p>
          <p v-if="feedback.reviewInfo.reason">
            <strong>原因:</strong> {{ feedback.reviewInfo.reason }}
          </p>
          <p v-if="feedback.reviewInfo.prUrl">
            <strong>PR:</strong>
            <a :href="feedback.reviewInfo.prUrl" target="_blank" rel="noopener">{{ feedback.reviewInfo.prUrl }}</a>
          </p>
        </div>
      </div>
    </div>

    <!-- 拒绝原因对话框 -->
    <div v-if="showRejectModal" class="modal-overlay" @click.self="showRejectModal = false">
      <div class="modal-content">
        <h3>拒绝原因</h3>
        <textarea 
          v-model="rejectReason" 
          placeholder="请输入拒绝原因..."
          class="form-input"
          rows="4"
        ></textarea>
        <div class="modal-actions">
          <button class="btn btn-secondary" @click="showRejectModal = false">取消</button>
          <button class="btn btn-danger" @click="confirmReject">确认拒绝</button>
        </div>
      </div>
    </div>

    <!-- 审核通过：改动预览 -->
    <div v-if="showDiffModal" class="modal-overlay" @click.self="showDiffModal = false">
      <div class="modal-content diff-modal">
        <h3>确认改动并创建 PR</h3>
        <p class="diff-sub">
          盒号 <b>{{ diffCtx.matchedBoxId || (diffCtx.feedback && diffCtx.feedback.boxId) }}</b>
          · 目标仓库 {{ diffCtx.target ? diffCtx.target.kind + ' / ' + diffCtx.target.base : '' }}
        </p>
        <div class="diff-hints" v-if="diffCtx.hints && diffCtx.hints.length">
          <div v-for="(h, i) in diffCtx.hints" :key="i">· {{ h }}</div>
        </div>
        <div class="diff-list" v-if="diffCtx.diffs && diffCtx.diffs.length">
          <div class="diff-row" v-for="(d, i) in diffCtx.diffs" :key="i">
            <code>{{ d.path }}</code>
            <span class="from">{{ d.before == null ? '（无）' : JSON.stringify(d.before) }}</span>
            <span class="arrow">→</span>
            <span class="to">{{ JSON.stringify(d.after) }}</span>
          </div>
        </div>
        <div class="diff-list" v-else>这条反馈没有产生任何字段变化。</div>
        <div v-if="approveError" class="save-error" style="margin-top:8px;">{{ approveError }}</div>
        <div class="modal-actions">
          <button class="btn btn-secondary" @click="showDiffModal = false">取消</button>
          <button class="btn btn-success" @click="confirmApprove" :disabled="approving || !(diffCtx.diffs && diffCtx.diffs.length)">
            {{ approving ? '提交中…' : '确认并提 PR' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 图片预览 -->
    <div v-if="previewImageUrl" class="image-preview-modal" @click="previewImageUrl = ''">
      <img :src="previewImageUrl" />
    </div>
  </div>
</template>

<script>
import axios from 'axios'

// 时间字段可能有两种形态：毫秒时间戳（数字或数字字符串）、ISO 字符串。
// 统一成一个可比数值，拿不到就返回 0 —— 排序时自然沉到最后，不会因为 NaN 让整个
// sort 的比较函数变成不确定顺序。
function toTs(v) {
  if (v === null || v === undefined || v === '') return 0
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000
  const str = String(v).trim()
  if (/^\d{10,}$/.test(str)) {
    const n = Number(str)
    return n > 1e12 ? n : n * 1000
  }
  const t = Date.parse(str)
  return isNaN(t) ? 0 : t
}

function reviewedAt(f) {
  const ri = (f && f.reviewInfo) || {}
  return ri.reviewTime || ri.updateTime || f.rejectTime || f.reviewTime || f.updateTime || 0
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n
}

export default {
  name: 'AdminReview',
  props: {
    username: {
      type: String,
      default: ''
    }
  },
  data() {
    return {
      currentFilter: 'all',
      feedbacks: [],
      showRejectModal: false,
      rejectReason: '',
      currentFeedback: null,
      currentIndex: -1,
      previewImageUrl: '',
      showDiffModal: false,
      diffCtx: { feedback: null, diffs: [], target: null, hints: [], matchedBoxId: '' },
      approving: false,
      approveError: '',
      blockedList: [],
      purging: false,
      retentionDays: 30,
      // 列表排序：newest（默认）/ oldest / reviewed。
      // 以前直接按接口数组顺序渲染，feedback.json 是追加写的 → 等于「最旧在前」，
      // 新反馈永远沉在最后一页，处理起来很别扭。
      sortMode: 'newest'
    }
  },
  computed: {
    pendingCount() {
      return this.feedbacks.filter(f => f.status === 'pending').length
    },
    approvedCount() {
      return this.feedbacks.filter(f => f.status === 'approved').length
    },
    rejectedCount() {
      return this.feedbacks.filter(f => f.status === 'rejected').length
    },
    filteredFeedbacks() {
      const list = this.currentFilter === 'all'
        ? this.feedbacks.slice()
        : this.feedbacks.filter(f => f.status === this.currentFilter)
      const mode = this.sortMode
      if (mode === 'oldest') {
        list.sort((a, b) => toTs(a.createTime) - toTs(b.createTime))
      } else if (mode === 'reviewed') {
        // 最近审核在前；没审过的（没有 reviewTime）一律排后面
        list.sort((a, b) => toTs(reviewedAt(b)) - toTs(reviewedAt(a)))
      } else {
        list.sort((a, b) => toTs(b.createTime) - toTs(a.createTime))
      }
      return list
    }
  },
  mounted() {
    this.loadFeedbacks()
    this.loadBlockList()
  },
  methods: {
    async loadBlockList() {
      try {
        // 走 axios：Authorization 由 App.vue 的拦截器统一带上
        const { data } = await axios.get('/api/admin/block-ip')
        if (data && data.success) this.blockedList = data.list || []
      } catch (e) {
        console.warn('加载封禁名单失败', e && e.message)
      }
    },

    sourceBlocked(feedback) {
      const c = feedback && feedback.client
      if (!c || !c.ipHash) return false
      return this.blockedList.some((x) => x && x.hash === c.ipHash)
    },

    async blockSource(feedback) {
      const c = feedback && feedback.client
      if (!c || !c.ipHash) return
      const reason = window.prompt(
        '封禁后该来源将无法再提交反馈。\n\n原因（会记录在名单里）：',
        '疑似恶意提交'
      )
      if (reason === null) return
      try {
        const { data } = await axios.post('/api/admin/block-ip', {
          action: 'block',
          hash: c.ipHash,
          masked: c.ipMasked || '',
          region: c.region || '',
          reason: String(reason || '').trim() || '人工封禁'
        })
        if (!data.success) throw new Error(data.error || '封禁失败')
        this.blockedList = data.list || []
        alert('已封禁该来源：' + (c.region || '') + ' ' + (c.ipMasked || ''))
      } catch (e) {
        alert('封禁失败：' + (e && e.message || e))
      }
    },

    async unblockSource(feedback) {
      const c = feedback && feedback.client
      if (!c || !c.ipHash) return
      try {
        const { data } = await axios.post('/api/admin/block-ip', { action: 'unblock', hash: c.ipHash })
        if (!data.success) throw new Error(data.error || '解封失败')
        this.blockedList = data.list || []
      } catch (e) {
        alert('解封失败：' + (e && e.message || e))
      }
    },

    // 加载反馈数据
    async loadFeedbacks() {
      try {
        // 走 axios：Authorization 由 App.vue 拦截器统一带上，后端才认得出 owner
        // cleanup=1：先同步清一次「已拒绝 + 超期」的老工单，再把精简后的列表返回
        const { data: result } = await axios.get('/api/feedback', { params: { cleanup: 1 } })
        if (result && result.success) {
          this.feedbacks.splice(0, this.feedbacks.length, ...(result.data || []))
          const c = result.cleanup
          if (c && c.days) this.retentionDays = c.days
          if (c && c.ok && c.removed && c.removed.length) {
            console.log('自动清理已拒绝反馈:', c.removed.length, '条')
            this.$nextTick(() => {})
          }
          // 注意：cleanup 可能是 {skipped:true}（12 小时节流内），此时 days 不回来，
          // 维护条继续用默认 30 —— 只是文案，不影响实际清理逻辑。
        }
      } catch (e) {
        console.error('加载反馈失败:', e)
      }
    },

    // 「12-09 11:32」；跨年才带年份，免得每行都一堆字
    fullTime(v) {
      const t = toTs(v)
      if (!t) return ''
      const d = new Date(t)
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
        ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    },

    // 相对时间：新提交一眼能看出「几分钟前」，比一串绝对时间好扫
    relTime(v) {
      const t = toTs(v)
      if (!t) return ''
      const diff = Date.now() - t
      if (diff < 0) return this.fullTime(v)
      const min = Math.floor(diff / 60000)
      if (min < 1) return '刚刚'
      if (min < 60) return min + ' 分钟前'
      const hr = Math.floor(min / 60)
      if (hr < 24) return hr + ' 小时前'
      const day = Math.floor(hr / 24)
      if (day < 8) return day + ' 天前'
      const d = new Date(t)
      const now = new Date()
      if (d.getFullYear() === now.getFullYear()) {
        return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
      }
      return this.fullTime(v)
    },

    // 立即清理：先 dryRun 拿清单，确认后再真删
    async purgeOldFeedbacks() {
      if (this.purging) return
      this.purging = true
      try {
        const { data: d } = await axios.post('/api/admin/cleanup-feedback', { dryRun: true })
        if (!d || !d.success) throw new Error((d && d.error) || '预览失败')
        if (!d.removedCount) {
          alert('没有需要清理的反馈（共 ' + (d.total || 0) + ' 条，保留 ' + (d.kept || 0) + ' 条）')
          return
        }
        const sample = (d.removed || []).slice(0, 8)
          .map(x => '#' + x.id + '  ' + (x.boxId || '') + '  ' + (x.type || '') + '  ' + (x.rejectedAt || '').slice(0, 10))
          .join('\n')
        const more = d.removedCount > 8 ? '\n…共 ' + d.removedCount + ' 条' : ''
        if (!confirm('将删除 ' + d.removedCount + ' 条「已拒绝且超过 ' + (d.days || 30) + ' 天」的反馈：\n\n' + sample + more + '\n\n确定删除？（不可撤销，但删的都是已拒绝的）')) return
        const { data: r } = await axios.post('/api/admin/cleanup-feedback', {})
        if (!r || !r.success) throw new Error((r && r.error) || '清理失败')
        alert('已清理 ' + r.removedCount + ' 条，剩余 ' + r.kept + ' 条')
        await this.loadFeedbacks()
      } catch (e) {
        alert('清理失败：' + ((e.response && e.response.data && e.response.data.error) || e.message))
      } finally {
        this.purging = false
      }
    },

    // 保存反馈数据
    saveFeedbacks() {
      localStorage.setItem('feedbackList', JSON.stringify(this.feedbacks))
    },

    // 设置筛选
    setFilter(filter) {
      this.currentFilter = filter
    },

    // 获取状态文本
    getStatusText(status) {
      const map = {
        pending: '待审核',
        approved: '已通过',
        rejected: '已拒绝'
      }
      return map[status] || status
    },

    // 获取字段名称
    getFieldName(field) {
      const map = {
        release_date: '发售日期',
        size: '尺寸',
        material: '材质',
        retail_price: '零售价格',
        type: '类型',
        replicate: '复刻信息',
        Box_ImageUrl: '官方图片',
        characters: '干员信息'
      }
      return map[field] || field
    },

    // 格式化时间
    formatTime(time) {
      if (!time) return ''
      const date = new Date(time)
      return date.toLocaleString('zh-CN')
    },

    // 预览图片
    previewImage(url) {
      this.previewImageUrl = url
    },

    // 通过审核：先 dryRun 拿 diff 给审核人看，确认后才真正提 PR
    async approveFeedback(feedback, index) {
      if (this.approving) return
      this.approving = true
      this.approveError = ''
      try {
        const { data } = await axios.post('/api/review/approve', { feedbackId: feedback.id, dryRun: true })
        if (!data || !data.success) {
          alert('无法自动生成改动：' + ((data && data.error) || '未知错误'))
          return
        }
        this.diffCtx = {
          feedback,
          diffs: data.diffs || [],
          target: data.target || null,
          hints: data.hints || [],
          matchedBoxId: data.boxId || '',
        }
        this.showDiffModal = true
      } catch (e) {
        const msg = (e.response && e.response.data && e.response.data.error) || e.message
        alert('预览改动失败：' + msg)
      } finally {
        this.approving = false
      }
    },

    async confirmApprove() {
      const fb = this.diffCtx.feedback
      if (!fb) return
      this.approving = true
      this.approveError = ''
      try {
        const { data } = await axios.post('/api/review/approve', { feedbackId: fb.id })
        if (!data || !data.success) {
          this.approveError = (data && data.error) || '提交失败'
          return
        }
        fb.status = 'approved'
        fb.reviewInfo = {
          reviewer: this.username,
          reviewTime: new Date().toISOString(),
          prUrl: data.prUrl,
          diffs: data.diffs
        }
        this.showDiffModal = false
        if (data.prUrl) window.open(data.prUrl, '_blank')
      } catch (e) {
        this.approveError = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.approving = false
      }
    },

    // 显示拒绝对话框
    showRejectDialog(feedback, index) {
      this.currentFeedback = feedback
      this.currentIndex = index
      this.rejectReason = ''
      this.showRejectModal = true
    },

    // 确认拒绝
    async confirmReject() {
      if (!this.rejectReason.trim()) {
        alert('请输入拒绝原因')
        return
      }

      try {
        const response = await fetch('/api/feedback-update', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            feedbackId: this.currentFeedback.id,
            status: 'rejected',
            reason: this.rejectReason
          })
        });
        
        if (response.ok) {
          this.currentFeedback.status = 'rejected';
          this.currentFeedback.reviewInfo = {
            reviewer: this.username,
            reviewTime: new Date().toISOString(),
            reason: this.rejectReason
          };
          
          this.showRejectModal = false;
          alert('已拒绝此反馈');
        } else {
          const result = await response.json();
          alert('操作失败: ' + result.error);
        }
      } catch (e) {
        console.error('拒绝失败:', e);
        alert('拒绝失败: ' + e.message);
      }
    }
  }
}
</script>

<style>
.admin-review-container {
  max-width: 1200px;
  margin: 0 auto;
  padding: 24px;
  display: block !important; /* 强制显示 */
  visibility: visible !important; /* 强制可见 */
}

/* 统计卡片 */
.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 16px;
  margin-bottom: 24px;
}

.stat-card {
  background: white;
  border-radius: 12px;
  padding: 24px;
  text-align: center;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
}

.stat-number {
  font-size: 48px;
  font-weight: 700;
  color: #409EFF;
}

.stat-label {
  font-size: 14px;
  color: #666;
  margin-top: 8px;
}

/* 筛选按钮 */
.maintenance-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 0 16px;
  padding: 10px 14px;
  border-radius: 10px;
  background: #f7f8fa;
  border: 1px solid #e6e8ee;
}
.maintenance-text { font-size: 13px; color: #6b7688; line-height: 1.5; }
.maintenance-btn {
  flex: none;
  padding: 6px 14px;
  border-radius: 8px;
  border: 1px solid #d7dbe3;
  background: #fff;
  color: #4a5261;
  font-size: 13px;
  cursor: pointer;
}
.maintenance-btn:hover:not(:disabled) { border-color: #b9c0cc; color: #2f3542; }
.maintenance-btn:disabled { opacity: .55; cursor: default; }

.sort-group {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.sort-label { font-size: 13px; color: #6b7688; }
.sort-select {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid #d7dbe3;
  background: #fff;
  color: #2f3542;
  font-size: 13px;
  cursor: pointer;
  outline: none;
}
.sort-select:focus { border-color: #b9c0cc; }

.feedback-time {
  font-size: 12px;
  color: #98a1b0;
  white-space: nowrap;
}

.filter-section {
  display: flex;
  gap: 8px;
  margin-bottom: 24px;
  flex-wrap: wrap;
}

.filter-btn {
  padding: 8px 16px;
  border: 1px solid #ddd;
  background: white;
  border-radius: 20px;
  cursor: pointer;
  transition: all 0.2s;
}

.filter-btn.active {
  background: #409EFF;
  color: white;
  border-color: #409EFF;
}

/* 反馈列表 */
.btn-mini {
  margin-left: 10px;
  padding: 2px 10px;
  font-size: 12px;
  border-radius: 6px;
  border: none;
  cursor: pointer;
}

.feedback-list {
  display: flex !important; /* 强制显示 */
  flex-direction: column;
  gap: 16px;
  visibility: visible !important; /* 强制可见 */
}

.feedback-card {
  background: white;
  border-radius: 12px;
  padding: 20px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
  border-left: 4px solid #999;
  display: block !important; /* 强制显示 */
  visibility: visible !important; /* 强制可见 */
}

.feedback-card.status-pending {
  border-left-color: #E6A23C;
}

.feedback-card.status-approved {
  border-left-color: #67C23A;
}

.feedback-card.status-rejected {
  border-left-color: #F56C6C;
}

/* 卡片头部 */
.feedback-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid #eee;
}

.feedback-meta {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}

.feedback-id {
  font-weight: 700;
  color: #333;
}

.feedback-box {
  background: #f0f0f0;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 13px;
}

.feedback-type {
  color: #666;
  font-size: 13px;
}

.feedback-status {
  padding: 4px 12px;
  border-radius: 12px;
  font-size: 12px;
  font-weight: 600;
}

.feedback-status.pending {
  background: #FDF6EC;
  color: #E6A23C;
}

.feedback-status.approved {
  background: #F0F9EB;
  color: #67C23A;
}

.feedback-status.rejected {
  background: #FEF0F0;
  color: #F56C6C;
}

/* 信息行 */
.info-row {
  margin-bottom: 12px;
}

.info-row label {
  display: block;
  font-weight: 600;
  color: #333;
  margin-bottom: 4px;
  font-size: 13px;
}

.tag-list {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.tag {
  background: #ECF5FF;
  color: #409EFF;
  padding: 2px 8px;
  border-radius: 4px;
  font-size: 12px;
}

.data-box {
  padding: 12px;
  border-radius: 8px;
  font-family: monospace;
  font-size: 13px;
  white-space: pre-wrap;
  word-break: break-all;
}

.data-box.error {
  background: #FEF0F0;
  border: 1px solid #FBC4C4;
  color: #F56C6C;
}

.data-box.success {
  background: #F0F9EB;
  border: 1px solid #C2E7B0;
  color: #67C23A;
}

.description {
  color: #666;
  line-height: 1.6;
}

.image-list {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.feedback-image {
  width: 80px;
  height: 80px;
  object-fit: cover;
  border-radius: 8px;
  cursor: pointer;
  transition: transform 0.2s;
}

.feedback-image:hover {
  transform: scale(1.1);
}

.contact {
  color: #409EFF;
}

/* 用户名旁边的公开署名意愿标签：审核时一眼看清这条能不能计入玩家贡献 */
.credit-flag {
  margin-left: 10px;
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 10px;
}
.credit-flag.on {
  color: #2e7d32;
  background: #e8f5e9;
}
.credit-flag.off {
  color: #8a8f99;
  background: #f2f3f5;
}

.time {
  color: #999;
  font-size: 13px;
}

/* 操作按钮 */
.feedback-actions {
  display: flex;
  gap: 8px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid #eee;
}

.btn {
  padding: 8px 16px;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  font-weight: 600;
  transition: all 0.2s;
}

.btn-success {
  background: #67C23A;
  color: white;
}

.btn-success:hover {
  background: #85CE61;
}

.btn-danger {
  background: #F56C6C;
  color: white;
}

.btn-danger:hover {
  background: #F78989;
}

.btn-secondary {
  background: #909399;
  color: white;
}

/* 审核信息 */
.review-info {
  margin-top: 16px;
  padding: 12px;
  background: #f9f9f9;
  border-radius: 8px;
  font-size: 13px;
}

.review-info p {
  margin: 4px 0;
}

/* 空状态 */
.empty-state {
  text-align: center;
  padding: 60px 20px;
  color: #999;
}

.empty-icon {
  font-size: 48px;
  margin-bottom: 16px;
}

/* 模态框 */
.diff-modal { max-width: 620px; width: 92vw; }
.diff-sub { font-size: 13px; color: #6b7280; margin: 4px 0 10px; }
.diff-hints { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; border-radius: 8px; padding: 8px 10px; font-size: 12.5px; line-height: 1.7; margin-bottom: 10px; }
.diff-list { max-height: 340px; overflow: auto; border: 1px solid #eef0f2; border-radius: 8px; padding: 8px 10px; font-size: 13px; }
.diff-row { display: flex; gap: 8px; align-items: baseline; padding: 4px 0; border-bottom: 1px dashed #f3f4f6; flex-wrap: wrap; }
.diff-row code { color: #3730a3; background: #eef2ff; border-radius: 4px; padding: 1px 5px; }
.diff-row .from { color: #b91c1c; text-decoration: line-through; }
.diff-row .arrow { color: #9ca3af; }
.diff-row .to { color: #047857; font-weight: 600; }
.modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.modal-content {
  background: white;
  border-radius: 12px;
  padding: 24px;
  width: 90%;
  max-width: 500px;
}

.modal-content h3 {
  margin: 0 0 16px;
}

.form-input {
  width: 100%;
  padding: 12px;
  border: 1px solid #ddd;
  border-radius: 8px;
  font-size: 14px;
  resize: vertical;
}

.modal-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 16px;
}

/* 图片预览 */
.image-preview-modal {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.9);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2000;
  cursor: pointer;
}

.image-preview-modal img {
  max-width: 90%;
  max-height: 90%;
  object-fit: contain;
}
</style>
