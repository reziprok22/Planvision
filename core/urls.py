from django.urls import path
from . import views

urlpatterns = [
    path('', views.landing, name='landing'),
    path('robots.txt', views.robots_txt, name='robots_txt'),
    path('sitemap.xml', views.sitemap_xml, name='sitemap_xml'),
    path('app/', views.app, name='app'),
    path('datenschutz/', views.datenschutz, name='datenschutz'),
    path('impressum/', views.impressum, name='impressum'),
    path('agb/', views.agb, name='agb'),
    path('statistik/', views.statistik, name='statistik'),
    path('upload', views.upload_file, name='upload'),
    path('upload_append', views.upload_append, name='upload_append'),
    path('gpu/warmup', views.gpu_warmup, name='gpu_warmup'),
    path('analyze_page', views.analyze_page, name='analyze_page'),
    path('save_training_data', views.save_training_data, name='save_training_data'),
    path('report_bug', views.report_bug, name='report_bug'),
    path('feedback', views.submit_feedback, name='submit_feedback'),
    path('project_files/<str:project_id>/<path:filename>', views.serve_project_file, name='serve_project_file'),
    # Online-Ablage ("Meine Projekte")
    path('cloud/projects', views.cloud_list, name='cloud_list'),
    path('cloud/projects/save', views.cloud_save, name='cloud_save'),
    path('cloud/projects/save/prepare', views.cloud_save_prepare, name='cloud_save_prepare'),
    path('cloud/projects/save/blobs', views.cloud_save_blobs, name='cloud_save_blobs'),
    path('cloud/projects/<uuid:project_id>/download', views.cloud_download, name='cloud_download'),
    path('cloud/projects/<uuid:project_id>/rename', views.cloud_rename, name='cloud_rename'),
    path('cloud/projects/<uuid:project_id>/duplicate', views.cloud_duplicate, name='cloud_duplicate'),
    path('cloud/projects/<uuid:project_id>/delete', views.cloud_delete, name='cloud_delete'),
]
