{{/* Nom court, surchargeable. */}}
{{- define "solera.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Nom complet des ressources : <release>-<chart>, sans doublon si la release
     porte déjà le nom du chart. 63 caractères est la limite d'un label. */}}
{{- define "solera.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "solera.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "solera.labels" -}}
helm.sh/chart: {{ include "solera.chart" . }}
{{ include "solera.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* Ces labels forment le selector du Deployment : il est immuable, donc rien
     de variable (version, tag) ne doit y figurer. */}}
{{- define "solera.selectorLabels" -}}
app.kubernetes.io/name: {{ include "solera.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Nom du PVC d'un volume : celui fourni par l'utilisateur, sinon le nôtre. */}}
{{- define "solera.claimName" -}}
{{- $ctx := .ctx -}}
{{- $vol := .vol -}}
{{- $cfg := index $ctx.Values.storage $vol -}}
{{- if $cfg.existingClaim -}}
{{- $cfg.existingClaim -}}
{{- else -}}
{{- printf "%s-%s" (include "solera.fullname" $ctx) $vol -}}
{{- end -}}
{{- end -}}

{{/* Image du conteneur : le tag donné tel quel, sinon appVersion. */}}
{{- define "solera.image" -}}
{{- printf "%s:%s" .Values.image.repository (.Values.image.tag | default .Chart.AppVersion) -}}
{{- end -}}

{{/* Image des pods d'environnement sans devcontainer.json : la valeur donnée, sinon
     la variante `workstation` de la version du serveur (`0.22.0-workstation`) ;
     `latest` et `workstation` mènent au tag `workstation`, que la release publie. */}}
{{- define "solera.envsDefaultImage" -}}
{{- $tag := .Values.image.tag | default .Chart.AppVersion | trimSuffix "-workstation" -}}
{{- $variant := ternary "workstation" (printf "%s-workstation" $tag) (has $tag (list "latest" "workstation")) -}}
{{- .Values.environments.defaultImage | default (printf "%s:%s" .Values.image.repository $variant) -}}
{{- end -}}

{{/* Le compte de service du pod de Solera : celui que crée le chart (`<fullname>` sans
     nom donné), sinon celui qu'on nomme, sinon `default`. */}}
{{- define "solera.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- .Values.serviceAccount.name | default (include "solera.fullname" .) -}}
{{- else -}}
{{- .Values.serviceAccount.name | default "default" -}}
{{- end -}}
{{- end -}}

{{/* L'identité de Solera auprès de l'API, telle que l'admission la voit. */}}
{{- define "solera.serviceAccountUser" -}}
{{- printf "system:serviceaccount:%s:%s" .Release.Namespace (include "solera.serviceAccountName" .) -}}
{{- end -}}

{{/* Nom des objets sans namespace (ClusterRole, ValidatingAdmissionPolicy) : deux
     releases de Solera dans un même cluster ne se marchent pas dessus. */}}
{{- define "solera.clusterName" -}}
{{- printf "%s-%s" .Release.Namespace (include "solera.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
